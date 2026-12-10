import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "@jest/globals";
import { COMPANION_PROTOCOL_VERSION, COMPANION_AUDIT_FEATURE, PERSISTENT_PROGRESS_FEATURE } from "@mcp-access-stack/edge-protocol";
import WebSocket, { WebSocketServer } from "ws";
import { CompanionConnector } from "../../../src/companion/connector.js";
import { CloudAuditQueue } from "../../../src/companion/cloud-audit-queue.js";
import { WakeOutbox } from "../../../src/edge/wake-outbox.js";
import {
  DesktopOAuthClient,
  type DesktopOAuthCredentialStore,
  type DesktopOAuthRefreshCredential,
} from "../../../src/companion/desktop-oauth.js";
import { LocalRepositoryManager } from "../../../src/companion/local-repository-manager.js";
import {
  EDGE_INTERNAL_ASSERTION_HEADER,
  EDGE_INTERNAL_PRINCIPAL_HEADER,
  decodeEdgeAuthenticatedPrincipal,
} from "../../../src/edge/internal-trust.js";

const execFileAsync = promisify(execFile);
const servers: Array<{ close(): Promise<void> }> = [];
const temporaryRoots: string[] = [];
const controllers: AbortController[] = [];
const INTERNAL_ASSERTION = "a".repeat(43);
const DEVICE_ID = "dev_11111111-1111-4111-8111-111111111111";
const USER_ID = "usr_22222222-2222-4222-8222-222222222222";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

function waitForMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      cleanup();
      try {
        resolve(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("socket closed before message"));
    };
    const cleanup = () => {
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.once("message", onMessage);
    socket.once("close", onClose);
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 3_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${label}.`)),
      timeoutMs,
    );
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function stopWebSocketServer(wss: WebSocketServer, http: Server): Promise<void> {
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => http.close(() => resolve()));
}

async function stopHttpServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  while (controllers.length > 0) controllers.pop()!.abort();
  while (servers.length > 0) await servers.pop()!.close();
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("CompanionConnector end-to-end", () => {
  it("registers the device and browser without an audited workspace, then reannounces after recovery", async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "mcp-v3-audit-isolation-")));
    temporaryRoots.push(dir);
    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(dir, "state"),
      managedRoot: path.join(dir, "managed"),
      homeDirectory: dir,
      exposeComputerWorkspace: true,
      computerRoots: [dir],
    });
    let workspaceReady = false;
    const cloudAudit = new CloudAuditQueue();
    const wakeDirectory = path.join(dir, "wake-outbox");
    const wakeOutbox = new WakeOutbox(wakeDirectory);
    const oauth = {
      getAccessToken: async () => ({ accessToken: "test-access-token" }),
    } as unknown as DesktopOAuthClient;
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/companion" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });
    const connection = new Promise<WebSocket>((resolve) => edgeWss.once("connection", resolve));
    let registered!: () => void;
    const registeredPromise = new Promise<void>((resolve) => { registered = resolve; });
    const controller = new AbortController();
    controllers.push(controller);
    const connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL("http://127.0.0.1:1/"),
      repositories,
      auditQueue: cloudAudit,
      wakeOutbox,
      workspaceReady: () => workspaceReady,
      capabilities: ["files", "terminal", "git", "browser", "elevation"],
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      webSocketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${edgePort}/companion`, options),
      log: (entry) => {
        if (entry.event === "local_runtime_registered") registered();
      },
    });
    expect(connector.diagnosticConnectionState).toBe("disconnected");
    const terminalEvent = { kind: "task" as const, taskId: "11111111-1111-4111-8111-111111111111", workspaceId: "computer", state: "succeeded" as const };
    connector.sendPersistentProgress(terminalEvent);
    const running = connector.run(controller.signal);
    const socket = await withTimeout(connection, "unaudited device connection");
    expect(connector.diagnosticConnectionState).toBe("connecting");
    const firstReadyPromise = waitForMessage(socket);
    socket.send(JSON.stringify({
      type: "companion-hello",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
    }));
    const first = await withTimeout(firstReadyPromise, "device-only registration");
    expect(first.type).toBe("companion-ready");
    expect(first.workspaces).toEqual([]);
    expect(first.materializations).toEqual([]);
    expect(first.registration).toMatchObject({ capabilities: ["browser"] });

    await cloudAudit.write({
      timestamp: "2026-11-04T20:00:00.000Z",
      operation: "listWorkspaces",
      workspaceId: "computer",
      durationMs: 1,
      status: "allowed",
    });
    expect(cloudAudit.status.pending).toBe(1);
    const auditBatchPromise = waitForMessage(socket);
    socket.send(JSON.stringify({
      type: "companion-registered",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      deviceId: DEVICE_ID,
      features: [COMPANION_AUDIT_FEATURE],
    }));
    await withTimeout(registeredPromise, "device registration without audit");
    expect(connector.diagnosticConnectionState).toBe("registered");
    const auditBatch = await withTimeout(auditBatchPromise, "cloud audit delivery");
    expect(auditBatch.type).toBe("companion-audit-batch");
    expect(auditBatch.entries).toEqual([
      expect.objectContaining({ operation: "listWorkspaces", status: "allowed" }),
    ]);
    socket.send(JSON.stringify({
      type: "companion-audit-ack",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      batchId: auditBatch.batchId,
    }));
    await withTimeout(new Promise<void>((resolve) => {
      const inspect = () => {
        if (cloudAudit.status.pending === 0) resolve();
        else setTimeout(inspect, 5);
      };
      inspect();
    }), "cloud audit acknowledgment");
    expect(cloudAudit.status.pending).toBe(0);
    expect(repositories.getDeviceId()).toBe(DEVICE_ID);
    const progressPromise = waitForMessage(socket);
    socket.send(JSON.stringify({ type: "companion-registered", protocolVersion: COMPANION_PROTOCOL_VERSION, deviceId: DEVICE_ID, features: [COMPANION_AUDIT_FEATURE, PERSISTENT_PROGRESS_FEATURE] }));
    expect(await withTimeout(progressPromise, "negotiated persistent progress")).toMatchObject({ type: "companion-wake-event", event: terminalEvent });
    expect(await readdir(wakeDirectory)).toHaveLength(1);
    const acknowledgedProgress = waitForMessage(socket);
    socket.send(JSON.stringify({ type: "companion-registered", protocolVersion: COMPANION_PROTOCOL_VERSION, deviceId: DEVICE_ID,
      features: [COMPANION_AUDIT_FEATURE, PERSISTENT_PROGRESS_FEATURE, "wakeAckV1"] }));
    const replay = await withTimeout(acknowledgedProgress, "replay with negotiated receipt");
    expect(replay).toMatchObject({ type: "companion-wake-event", event: terminalEvent, deliveryId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    socket.send(JSON.stringify({ type: "edge-wake-ack", protocolVersion: COMPANION_PROTOCOL_VERSION, deliveryId: replay.deliveryId }));
    const deadline = Date.now() + 2_000;
    while ((await readdir(wakeDirectory)).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(await readdir(wakeDirectory)).toEqual([]);

    workspaceReady = true;
    const recoveredReadyPromise = waitForMessage(socket);
    await connector.announceState();
    const recovered = await withTimeout(recoveredReadyPromise, "recovered audited workspace");
    expect(recovered.type).toBe("companion-ready");
    expect(recovered.registration).toMatchObject({
      capabilities: ["files", "terminal", "git", "browser", "elevation"],
    });
    expect(recovered.workspaces).toEqual(expect.arrayContaining([
      expect.objectContaining({ workspaceKind: "aggregate", name: "Local computer" }),
    ]));
    controller.abort();
    await withTimeout(running, "device shutdown");
    expect(connector.diagnosticConnectionState).toBe("stopped");
  }, 10_000);


  it("authenticates, announces repositories, persists device registration, relays MCP and cancels in-flight work", async () => {
    const temporaryRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "mcp-v3-companion-e2e-")),
    );
    temporaryRoots.push(temporaryRoot);
    const repository = path.join(temporaryRoot, "project");
    await mkdir(repository, { recursive: true });
    await execFileAsync("git", ["init", repository]);
    const staleRepository = path.join(temporaryRoot, "stale-project");
    await mkdir(staleRepository);
    await execFileAsync("git", ["init", staleRepository]);
    const missingRepository = path.join(temporaryRoot, "missing-project");
    await mkdir(missingRepository);
    await execFileAsync("git", ["init", missingRepository]);

    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(temporaryRoot, "state"),
      managedRoot: path.join(temporaryRoot, "managed"),
      homeDirectory: temporaryRoot,
      exposeComputerWorkspace: true,
      computerRoots: [temporaryRoot],
    });
    await repositories.bindRepositories([{
      repositoryId: "repo_33333333-3333-4333-8333-333333333333",
      name: "project",
      path: repository,
      workspaceId: "project",
      remoteUrls: [],
      managed: false,
    }, {
      repositoryId: "repo_44444444-4444-4444-8444-444444444444",
      name: "stale-project",
      path: staleRepository,
      workspaceId: "stale-project",
      remoteUrls: [],
      managed: false,
    }, {
      repositoryId: "repo_55555555-5555-4555-8555-555555555555",
      name: "missing-project",
      path: missingRepository,
      workspaceId: "missing-project",
      remoteUrls: [],
      managed: false,
    }]);
    // A folder without Git remains accessible; a missing folder stays bound but offline.
    await rm(path.join(staleRepository, ".git"), { recursive: true });
    await rm(missingRepository, { recursive: true });
    expect(repositories.listBindings()).toHaveLength(3);

    let storedCredential: DesktopOAuthRefreshCredential | null = {
      clientId: "client-1",
      scope: "workspaces:read",
      refreshToken: "refresh-token-old-value",
    };
    const credentialStore: DesktopOAuthCredentialStore = {
      read: async () => storedCredential ? { ...storedCredential } : null,
      write: async (value) => { storedCredential = { ...value }; },
      clear: async () => { storedCredential = null; },
    };
    const oauth = new DesktopOAuthClient({
      edgeBaseUrl: new URL("https://edge.example/"),
      credentialStore,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe("/token");
        const body = init?.body as URLSearchParams;
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("refresh_token")).toBe("refresh-token-old-value");
        return Response.json({
          access_token: "access-token-value",
          refresh_token: "refresh-token-new-value",
          expires_in: 3600,
          token_type: "Bearer",
          scope: "workspaces:read",
        });
      },
      now: () => 1_000,
    });

    let relayAssertion: string | undefined;
    let relayPrincipal: ReturnType<typeof decodeEdgeAuthenticatedPrincipal> = null;
    let relayAuthorization: string | undefined;
    let latencyId: string | undefined;
    let relayId: string | undefined;
    const latencyEvents: Record<string, unknown>[] = [];
    let cancelStarted!: () => void;
    let cancelClosed!: () => void;
    const cancelStartedPromise = new Promise<void>((resolve) => { cancelStarted = resolve; });
    const cancelClosedPromise = new Promise<void>((resolve) => { cancelClosed = resolve; });

    const localServer = createServer((request: IncomingMessage, response: ServerResponse) => {
      if (request.headers["x-openai-session"] === "cancel-session") {
        request.once("close", cancelClosed);
        cancelStarted();
        return;
      }

      relayAssertion = request.headers[EDGE_INTERNAL_ASSERTION_HEADER] as string | undefined;
      const encodedPrincipal = request.headers[EDGE_INTERNAL_PRINCIPAL_HEADER];
      relayPrincipal = typeof encodedPrincipal === "string"
        ? decodeEdgeAuthenticatedPrincipal(encodedPrincipal)
        : null;
      relayAuthorization = request.headers.authorization;
      latencyId = request.headers["x-mcp-browser-latency-id"] as string | undefined;
      relayId = request.headers["x-mcp-browser-relay-id"] as string | undefined;
      response.statusCode = 202;
      response.setHeader("content-type", "application/json");
      response.setHeader("www-authenticate", "Bearer local");
      response.setHeader("x-local-secret", "must-not-leak");
      response.end(JSON.stringify({ relayed: true }));
    });
    const localPort = await listen(localServer);
    servers.push({ close: () => stopHttpServer(localServer) });

    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/companion" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    let handshakeAuthorization: string | undefined;
    const edgeConnection = new Promise<WebSocket>((resolve) => {
      edgeWss.once("connection", (socket, request) => {
        handshakeAuthorization = request.headers.authorization;
        resolve(socket);
      });
    });

    let registered!: () => void;
    const registeredPromise = new Promise<void>((resolve) => { registered = resolve; });
    let requestedEdgeUrl = "";
    const controller = new AbortController();
    controllers.push(controller);
    const connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL(`http://127.0.0.1:${localPort}/`),
      repositories,
      displayName: "Integration Device",
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 120_000,
      webSocketFactory: (url, options) => {
        requestedEdgeUrl = url.href;
        return new WebSocket(`ws://127.0.0.1:${edgePort}/companion`, options);
      },
      log: (entry) => {
        if (entry.event === "browser_latency") latencyEvents.push(entry);
        if (entry.event === "local_runtime_registered") registered();
      },
    });
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await withTimeout(edgeConnection, "companion WebSocket connection");

    expect(requestedEdgeUrl).toBe("wss://edge.example/companion");
    expect(handshakeAuthorization).toBe("Bearer access-token-value");
    expect(storedCredential?.refreshToken).toBe("refresh-token-new-value");

    const readyPromise = waitForMessage(edgeSocket);
    edgeSocket.send(JSON.stringify({
      type: "companion-hello",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
    }));
    const ready = await withTimeout(readyPromise, "companion-ready");
    expect(ready).toMatchObject({
      type: "companion-ready",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      registration: {
        displayName: "Integration Device",
      },
      workspaces: expect.arrayContaining([
        expect.objectContaining({ workspaceKind: "aggregate", name: "Local computer" }),
        expect.objectContaining({ workspaceId: "project", name: "project" }),
        expect.objectContaining({ workspaceId: "stale-project", name: "stale-project" }),
      ]),
      materializations: expect.arrayContaining([
        expect.objectContaining({
          repositoryId: "repo_33333333-3333-4333-8333-333333333333",
          workspaceId: "project",
        }),
        expect.objectContaining({
          repositoryId: "repo_44444444-4444-4444-8444-444444444444",
          workspaceId: "stale-project",
        }),
      ]),
    });
    expect(ready.workspaces).toHaveLength(3);
    expect(ready.materializations).toHaveLength(2);
    expect(repositories.listBindings()).toHaveLength(3);

    edgeSocket.send(JSON.stringify({
      type: "companion-registered",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      deviceId: DEVICE_ID,
    }));
    await withTimeout(registeredPromise, "companion registration");
    expect(repositories.getDeviceId()).toBe(DEVICE_ID);

    const principal = {
      subject: `user:${USER_ID}`,
      scopes: ["workspaces:read"],
      ownerScope: "owner",
      userId: USER_ID,
    };
    const relayedPromise = waitForMessage(edgeSocket);
    edgeSocket.send(JSON.stringify({
      type: "http-request",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId: "relay-1",
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: "Bearer must-not-forward",
        "content-type": "application/json",
        "x-openai-session": "relay-session",
        "x-mcp-browser-latency-id": "11111111-1111-4111-8111-111111111111",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_snapshot", arguments: {} } }),
      principal,
    }));

    const relayed = await withTimeout(relayedPromise, "relayed MCP response");
    expect(relayed).toMatchObject({
      type: "http-response",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId: "relay-1",
      status: 202,
      body: JSON.stringify({ relayed: true }),
      headers: {
        "content-type": "application/json",
        "www-authenticate": "Bearer local",
      },
    });
    expect((relayed.headers as Record<string, string>)["x-local-secret"]).toBeUndefined();
    expect(relayAssertion).toBe(INTERNAL_ASSERTION);
    expect(relayAuthorization).toBeUndefined();
    expect(latencyId).toBe("11111111-1111-4111-8111-111111111111");
    expect(relayId).toBe("relay-1");
    expect(latencyEvents[0]).toMatchObject({ requestId: latencyId, layer: "companion_connector", outcome: "success" });
    expect(JSON.stringify(latencyEvents)).not.toMatch(/access-token|refresh-token|must-not-forward|relayed/);
    expect(relayPrincipal).toEqual(principal);

    edgeSocket.send(JSON.stringify({
      type: "http-request",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId: "cancel-1",
      method: "POST",
      path: "/mcp",
      headers: {
        "content-type": "application/json",
        "x-openai-session": "cancel-session",
      },
      body: "{}",
      principal,
    }));
    await withTimeout(cancelStartedPromise, "local cancellable request start");
    edgeSocket.send(JSON.stringify({
      type: "http-cancel",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId: "cancel-1",
      reason: "client_disconnected",
    }));
    await withTimeout(cancelClosedPromise, "local request cancellation");

    controller.abort();
    await withTimeout(runPromise, "connector shutdown");
  }, 20_000);

  it("logs safe OAuth transport codes without revealing exception messages or credentials", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "mcp-v3-companion-auth-log-")));
    temporaryRoots.push(root);
    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(root, "state"),
      managedRoot: path.join(root, "managed"),
      homeDirectory: root,
    });
    const oauth = new DesktopOAuthClient({
      edgeBaseUrl: new URL("https://edge.example/"),
      credentialStore: {
        read: async () => ({
          clientId: "client-test", scope: "workspaces:read", refreshToken: "DO_NOT_LOG_SECRET",
        }),
        write: async () => undefined,
        clear: async () => undefined,
      },
      fetchImpl: async () => {
        throw Object.assign(new TypeError("DO_NOT_LOG_ERROR_MESSAGE"), {
          cause: Object.assign(new Error("DO_NOT_LOG_CAUSE"), { code: "ECONNRESET" }),
        });
      },
    });
    const logs: Record<string, unknown>[] = [];
    const controller = new AbortController();
    controllers.push(controller);
    const connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL("http://127.0.0.1:1/"),
      repositories,
      reconnectMinMs: 100,
      reconnectMaxMs: 100,
      log: (entry) => { logs.push(entry); },
    });
    const running = connector.run(controller.signal);
    await withTimeout(new Promise<void>((resolve) => {
      const poll = () => {
        if (logs.some((entry) => entry.event === "local_runtime_auth_failed")) resolve();
        else setTimeout(poll, 5);
      };
      poll();
    }), "OAuth diagnostic event");
    controller.abort();
    await withTimeout(running, "OAuth diagnostic shutdown");
    expect(logs).toContainEqual({
      event: "local_runtime_auth_failed", reason: "TypeError", code: "ECONNRESET",
    });
    expect(JSON.stringify(logs)).not.toMatch(/DO_NOT_LOG_/u);
  }, 10_000);

  it("treats Edge supersession close code 4000 as terminal and does not reconnect", async () => {
    const temporaryRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "mcp-v3-companion-superseded-")),
    );
    temporaryRoots.push(temporaryRoot);
    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(temporaryRoot, "state"),
      managedRoot: path.join(temporaryRoot, "managed"),
      homeDirectory: temporaryRoot,
    });
    let storedCredential: DesktopOAuthRefreshCredential | null = {
      clientId: "client-superseded",
      scope: "workspaces:read",
      refreshToken: "refresh-superseded",
    };
    const oauth = new DesktopOAuthClient({
      edgeBaseUrl: new URL("https://edge.example/"),
      credentialStore: {
        read: async () => storedCredential ? { ...storedCredential } : null,
        write: async (value) => { storedCredential = { ...value }; },
        clear: async () => { storedCredential = null; },
      },
      fetchImpl: async () => Response.json({
        access_token: "access-token-superseded",
        refresh_token: "refresh-superseded",
        expires_in: 3600,
        token_type: "Bearer",
        scope: "workspaces:read",
      }),
      now: () => 1_000,
    });

    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/companion" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    let connectionCount = 0;
    let closeRegisteredSocket: (() => void) | undefined;
    edgeWss.on("connection", (socket) => {
      connectionCount += 1;
      socket.send(JSON.stringify({
        type: "companion-hello",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
      }));
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (message.type === "companion-ready") {
          socket.send(JSON.stringify({
            type: "companion-registered",
            protocolVersion: COMPANION_PROTOCOL_VERSION,
            deviceId: DEVICE_ID,
          }));
          closeRegisteredSocket = () => socket.close(4000, "device reconnected");
        }
      });
    });

    const logs: Array<Record<string, unknown>> = [];
    const connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL("http://127.0.0.1:1/"),
      repositories,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      webSocketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${edgePort}/companion`, options),
      log: (entry) => {
        logs.push(entry);
        if (entry.event === "local_runtime_registered") {
          setImmediate(() => closeRegisteredSocket?.());
        }
      },
    });

    await withTimeout(connector.run(), "superseded connector shutdown");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(connectionCount).toBe(1);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "local_runtime_superseded" }),
      expect.objectContaining({ event: "local_runtime_socket_closed", code: 4000, registered: true }),
    ]));
  }, 10_000);

  it.each([
    ["offers", ["userMessagesV1"], [2, 0]],
    ["does not offer", undefined, []],
  ] as const)("announces waiting popup messages only when the Edge %s them", async (_label, features, expected) => {
    const temporaryRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "mcp-v3-companion-messages-")),
    );
    temporaryRoots.push(temporaryRoot);
    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(temporaryRoot, "state"),
      managedRoot: path.join(temporaryRoot, "managed"),
      homeDirectory: temporaryRoot,
    });
    let storedCredential: DesktopOAuthRefreshCredential | null = {
      clientId: "client-messages",
      scope: "workspaces:read",
      refreshToken: "refresh-messages",
    };
    const oauth = new DesktopOAuthClient({
      edgeBaseUrl: new URL("https://edge.example/"),
      credentialStore: {
        read: async () => storedCredential ? { ...storedCredential } : null,
        write: async (value) => { storedCredential = { ...value }; },
        clear: async () => { storedCredential = null; },
      },
      fetchImpl: async () => Response.json({
        access_token: "access-token-messages",
        refresh_token: "refresh-messages",
        expires_in: 3600,
        token_type: "Bearer",
        scope: "workspaces:read",
      }),
      now: () => 1_000,
    });

    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/companion" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    const announced: number[] = [];
    let connector!: CompanionConnector;
    edgeWss.on("connection", (socket) => {
      socket.send(JSON.stringify({ type: "companion-hello", protocolVersion: COMPANION_PROTOCOL_VERSION }));
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (message.type === "companion-user-messages") {
          announced.push(message.pending as number);
          // Registration persists the device asynchronously. Only announce the
          // next count after the Edge receives the initial registered count.
          if (expected.length === 2 && announced.length === 1 && message.pending === 2) {
            connector.announceUserMessages(0);
          }
        }
        if (message.type !== "companion-ready") return;
        socket.send(JSON.stringify({
          type: "companion-registered",
          protocolVersion: COMPANION_PROTOCOL_VERSION,
          deviceId: DEVICE_ID,
          ...(features === undefined ? {} : { features }),
        }));
        setTimeout(() => {
          // Close once what is expected has arrived, or soon after when nothing is expected.
          const closeAt = Date.now() + 500;
          const closeWhenDone = () => {
            if (announced.length >= expected.length || Date.now() > closeAt) socket.close(4000, "device reconnected");
            else setTimeout(closeWhenDone, 10);
          };
          setTimeout(closeWhenDone, 20);
        }, 20);
      });
    });

    connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL("http://127.0.0.1:1/"),
      repositories,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      webSocketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${edgePort}/companion`, options),
      pendingUserMessages: () => 2,
    });

    await withTimeout(connector.run(), "messages connector shutdown");
    expect(announced).toEqual(expected);
  }, 10_000);

  it("takes an update request from the Edge and answers it once the Edge offers companionUpdateV1", async () => {
    const temporaryRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "mcp-v3-companion-update-")));
    temporaryRoots.push(temporaryRoot);
    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(temporaryRoot, "state"),
      managedRoot: path.join(temporaryRoot, "managed"),
      homeDirectory: temporaryRoot,
    });
    let storedCredential: DesktopOAuthRefreshCredential | null = {
      clientId: "client-messages", scope: "workspaces:read", refreshToken: "refresh-messages",
    };
    const oauth = new DesktopOAuthClient({
      edgeBaseUrl: new URL("https://edge.example/"),
      credentialStore: {
        read: async () => storedCredential ? { ...storedCredential } : null,
        write: async (value) => { storedCredential = { ...value }; },
        clear: async () => { storedCredential = null; },
      },
      fetchImpl: async () => Response.json({
        access_token: "access-token-messages", refresh_token: "refresh-messages", expires_in: 3600,
        token_type: "Bearer", scope: "workspaces:read",
      }),
      now: () => 1_000,
    });
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/companion" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    const request = { updateId: "upd_00000000-0000-4000-8000-000000000001", tag: "v1.1.0-companion.4242", attempt: 2 };
    const status = { updateId: request.updateId, phase: "prepare" as const, state: "running" as const, attempt: request.attempt };
    const answered: unknown[] = [];
    edgeWss.on("connection", (socket) => {
      socket.send(JSON.stringify({ type: "companion-hello", protocolVersion: COMPANION_PROTOCOL_VERSION }));
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (message.type === "companion-update-status") {
          answered.push(message.status);
          socket.close(4000, "device reconnected");
        }
        if (message.type !== "companion-ready") return;
        socket.send(JSON.stringify({ type: "companion-registered", protocolVersion: COMPANION_PROTOCOL_VERSION,
          deviceId: DEVICE_ID, features: ["companionUpdateV1"] }));
        socket.send(JSON.stringify({ type: "companion-update-request", protocolVersion: COMPANION_PROTOCOL_VERSION, request }));
      });
    });

    const requests: unknown[] = [];
    let connector!: CompanionConnector;
    connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL("http://127.0.0.1:1/"),
      repositories,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      webSocketFactory: (_url, options) => new WebSocket(`ws://127.0.0.1:${edgePort}/companion`, options),
      onCompanionUpdateRequest: (received) => {
        requests.push(received);
        connector.sendCompanionUpdateStatus(status);
      },
    });

    await withTimeout(connector.run(), "update connector shutdown");
    expect(requests).toEqual([request]);
    expect(answered).toEqual([status]);
  }, 10_000);

  it("reconnects when a registered companion socket stops acknowledging heartbeats", async () => {
    const temporaryRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "mcp-v3-companion-heartbeat-")),
    );
    temporaryRoots.push(temporaryRoot);
    const repositories = await LocalRepositoryManager.create({
      stateDirectory: path.join(temporaryRoot, "state"),
      managedRoot: path.join(temporaryRoot, "managed"),
      homeDirectory: temporaryRoot,
    });

    let storedCredential: DesktopOAuthRefreshCredential | null = {
      clientId: "client-heartbeat",
      scope: "workspaces:read",
      refreshToken: "refresh-heartbeat",
    };
    const oauth = new DesktopOAuthClient({
      edgeBaseUrl: new URL("https://edge.example/"),
      credentialStore: {
        read: async () => storedCredential ? { ...storedCredential } : null,
        write: async (value) => { storedCredential = { ...value }; },
        clear: async () => { storedCredential = null; },
      },
      fetchImpl: async () => Response.json({
        access_token: "access-token-heartbeat",
        refresh_token: "refresh-heartbeat",
        expires_in: 3600,
        token_type: "Bearer",
        scope: "workspaces:read",
      }),
      now: () => 1_000,
    });

    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/companion" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    let connectionCount = 0;
    let secondConnected!: () => void;
    const secondConnectedPromise = new Promise<void>((resolve) => { secondConnected = resolve; });
    edgeWss.on("connection", (socket) => {
      const connectionNumber = ++connectionCount;
      socket.send(JSON.stringify({
        type: "companion-hello",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
      }));
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (message.type === "companion-ready") {
          socket.send(JSON.stringify({
            type: "companion-registered",
            protocolVersion: COMPANION_PROTOCOL_VERSION,
            deviceId: DEVICE_ID,
          }));
          if (connectionNumber === 2) secondConnected();
          return;
        }
        if (message.type === "companion-heartbeat" && connectionNumber > 1) {
          socket.send(JSON.stringify({
            type: "companion-heartbeat-ack",
            protocolVersion: COMPANION_PROTOCOL_VERSION,
            heartbeatId: message.heartbeatId,
          }));
        }
      });
    });

    const logEntries: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    controllers.push(controller);
    const connector = new CompanionConnector({
      edgeBaseUrl: new URL("https://edge.example/"),
      oauth,
      internalAssertion: INTERNAL_ASSERTION,
      localBaseUrl: new URL("http://127.0.0.1:1/"),
      repositories,
      displayName: "Heartbeat Device",
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 40,
      webSocketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${edgePort}/companion`, options),
      log: (entry) => { logEntries.push(entry); },
    });

    const runPromise = connector.run(controller.signal);
    await withTimeout(secondConnectedPromise, "companion heartbeat reconnect");
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(connectionCount).toBe(2);
    expect(logEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "local_runtime_heartbeat_timeout" }),
    ]));

    controller.abort();
    await withTimeout(runPromise, "heartbeat connector shutdown");
  }, 10_000);
});
