import { afterEach, describe, expect, it } from "@jest/globals";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { EDGE_PROTOCOL_VERSION, MAX_EDGE_RESPONSE_BODY_BYTES, isAllowedEdgeRequest, parseConnectorToEdgeMessage } from "@mcp-access-stack/edge-protocol";
import { EdgeConnector } from "../../../src/edge/connector.js";
import { WakeOutbox } from "../../../src/edge/wake-outbox.js";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const servers: Array<{ close(): Promise<void> }> = [];
const TEST_PRINCIPAL = { subject: "owner:test", scopes: ["mcp:tools"], ownerScope: "owner" };
const TEST_INTERNAL_ASSERTION = "a".repeat(43);

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return address.port;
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

function waitForConnection(wss: WebSocketServer): Promise<WebSocket> {
  return new Promise((resolve) => wss.once("connection", resolve));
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
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

describe("edge protocol route allowlist", () => {
  it("keeps the Edge response relay budget at 8 MiB for duplicated multimodal screenshot payloads", () => {
    expect(MAX_EDGE_RESPONSE_BODY_BYTES).toBe(8 * 1024 * 1024);
  });

  it("preserves only the MCP and Owner OAuth methods required by the embedded Gateway", () => {
    expect(isAllowedEdgeRequest("POST", "/mcp")).toBe(true);
    expect(isAllowedEdgeRequest("GET", "/authorize?client_id=test")).toBe(true);
    expect(isAllowedEdgeRequest("POST", "/authorize")).toBe(true);
    expect(isAllowedEdgeRequest("POST", "/token")).toBe(true);
    expect(isAllowedEdgeRequest("GET", "/.well-known/oauth-authorization-server")).toBe(true);
    expect(isAllowedEdgeRequest("GET", "/.well-known/oauth-protected-resource/mcp")).toBe(true);
    expect(isAllowedEdgeRequest("POST", "/.well-known/oauth-authorization-server")).toBe(false);
    expect(isAllowedEdgeRequest("GET", "/.well-known/oauth-protected-resource/other")).toBe(false);
    expect(isAllowedEdgeRequest("GET", "/arbitrary")).toBe(false);
  });
});
describe("EdgeConnector", () => {
  it("qualifies the outbound connection as protocol v3 for cutover routing", async () => {
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    let observedUrl = "";
    const connectionPromise = new Promise<WebSocket>((resolve) => {
      edgeWss.once("connection", (socket, request) => {
        observedUrl = request.url ?? "";
        resolve(socket);
      });
    });
    const controller = new AbortController();
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: "http://127.0.0.1:39999/",
      token: "v".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
    });
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;
    expect(observedUrl).toBe(`/connector?protocol=${EDGE_PROTOCOL_VERSION}`);

    controller.abort();
    edgeSocket.terminate();
    await runPromise;
  });

  it("holds wake events until an Edge that offers wakeEventsV1 is there, then sends them", async () => {
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });
    const connectionPromise = waitForConnection(edgeWss);
    const controller = new AbortController();
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: "http://127.0.0.1:9/",
      token: "t".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 5_000,
    });
    const event = { kind: "checks", watchId: "0f8fad5b-d9cb-469f-a165-70867728950e", workspaceId: "mcp-access-stack",
      repository: "iFael/mcp-access-stack", commitSha: "a".repeat(40), state: "passed" } as const;
    connector.sendWakeEvent(event);
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;
    // Both arrive back to back, so one listener collects them.
    const received: Array<Record<string, unknown>> = [];
    edgeSocket.on("message", (data) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    edgeSocket.send(JSON.stringify({ type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION, features: ["wakeEventsV1"] }));
    const deadline = Date.now() + 5_000;
    while (received.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received[0]).toMatchObject({ type: "connector-ready" });
    expect(received[1]).toEqual({ type: "connector-wake-event", protocolVersion: EDGE_PROTOCOL_VERSION, event });
    controller.abort();
    await runPromise;
  });

  it("replays the same durable event after a lost ACK and connector restart", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "connector-wake-"));
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const port = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });
    const event = { kind: "task", taskId: "11111111-1111-4111-8111-111111111111", workspaceId: "workspace", state: "succeeded" } as const;
    const options = { edgeUrl: `ws://127.0.0.1:${port}/connector`, localBaseUrl: "http://127.0.0.1:9/",
      token: "t".repeat(48), internalAssertion: TEST_INTERNAL_ASSERTION, reconnectMinMs: 10, reconnectMaxMs: 20,
      heartbeatIntervalMs: 5_000 };
    const controllers: AbortController[] = [];
    const runs: Promise<void>[] = [];
    async function connect(queue: WakeOutbox) {
      const connection = waitForConnection(edgeWss);
      const controller = new AbortController();
      controllers.push(controller);
      runs.push(new EdgeConnector({ ...options, wakeOutbox: queue }).run(controller.signal));
      const socket = await connection;
      const messages: Record<string, unknown>[] = [];
      socket.on("message", data => messages.push(JSON.parse(data.toString())));
      socket.send(JSON.stringify({ type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION, features: ["wakeEventsV1", "wakeAckV1"] }));
      const deadline = Date.now() + 3_000;
      while (messages.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(messages[0]).toMatchObject({ type: "connector-ready" });
      expect(messages[1]).toMatchObject({ type: "connector-wake-event", event, deliveryId: expect.stringMatching(/^[a-f0-9]{64}$/) });
      return { socket, message: messages[1]! };
    }
    try {
      const queue = new WakeOutbox(directory);
      queue.enqueue(event);
      const first = await connect(queue);
      expect(readdirSync(directory)).toHaveLength(1);
      controllers[0]!.abort();
      await runs[0];
      const second = await connect(new WakeOutbox(directory));
      expect(second.message).toEqual(first.message);
      second.socket.send(JSON.stringify({ type: "edge-wake-ack", protocolVersion: EDGE_PROTOCOL_VERSION, deliveryId: "f".repeat(64) }));
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(readdirSync(directory)).toHaveLength(1);
      second.socket.send(JSON.stringify({ type: "edge-wake-ack", protocolVersion: EDGE_PROTOCOL_VERSION, deliveryId: second.message.deliveryId }));
      const deadline = Date.now() + 2_000;
      while (readdirSync(directory).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      controllers.forEach(controller => controller.abort());
      await Promise.all(runs);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the end of an MCP update from an Edge that does not offer updateWakeV1", async () => {
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });
    const connectionPromise = waitForConnection(edgeWss);
    const controller = new AbortController();
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: "http://127.0.0.1:9/",
      token: "t".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 5_000,
    });
    const update = { kind: "update", updateId: "upd_00000000-0000-4000-8000-000000000001", workspaceId: "mcp-access-stack",
      state: "succeeded" } as const;
    const task = { kind: "task", taskId: "0f8fad5b-d9cb-469f-a165-70867728950e", workspaceId: "mcp-access-stack", state: "succeeded" } as const;
    connector.sendWakeEvent(update);
    connector.sendWakeEvent(task);
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;
    const received: Array<Record<string, unknown>> = [];
    edgeSocket.on("message", (data) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    edgeSocket.send(JSON.stringify({ type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION, features: ["wakeEventsV1"] }));
    const deadline = Date.now() + 5_000;
    while (received.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([
      expect.objectContaining({ type: "connector-ready" }),
      { type: "connector-wake-event", protocolVersion: EDGE_PROTOCOL_VERSION, event: task },
    ]);
    controller.abort();
    await runPromise;
  });

  it("holds only the latest steps of each plan until an Edge that offers progressV1 is there", async () => {
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });
    const connectionPromise = waitForConnection(edgeWss);
    const controller = new AbortController();
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: "http://127.0.0.1:9/",
      token: "t".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 5_000,
    });
    const planId = "plan_00000000-0000-4000-8000-000000000001";
    connector.sendProgress({ planId, steps: [{ text: "Catálogo do Edge", state: "doing" }] });
    const latest = { planId, steps: [{ text: "Catálogo do Edge", state: "done" as const }],
      activity: { status: "idle" as const, observedAt: "2026-12-01T18:00:00.000Z" } };
    connector.sendProgress(latest);
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;
    const received: Array<Record<string, unknown>> = [];
    edgeSocket.on("message", (data) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    edgeSocket.send(JSON.stringify({ type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION, features: ["progressV1"] }));
    const deadline = Date.now() + 5_000;
    while (received.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([
      expect.objectContaining({ type: "connector-ready" }),
      { type: "connector-progress", protocolVersion: EDGE_PROTOCOL_VERSION,
        update: { planId: latest.planId, steps: latest.steps }, activity: latest.activity },
    ]);
    controller.abort();
    await runPromise;
  });

  it("asks companions to install an update only through an Edge that offers companionUpdateV1, and hands back their answer", async () => {
    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });
    const connectionPromise = waitForConnection(edgeWss);
    const controller = new AbortController();
    const answers: unknown[] = [];
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: "http://127.0.0.1:9/",
      token: "t".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 5_000,
      onCompanionUpdateStatus: (status) => answers.push(status),
    });
    const request = { updateId: "upd_00000000-0000-4000-8000-000000000001", tag: "v1.1.0-companion.4242", attempt: 2 };
    // Not held: the update asks again while it waits.
    connector.requestCompanionUpdate(request);
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;
    const received: Array<Record<string, unknown>> = [];
    edgeSocket.on("message", (data) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    edgeSocket.send(JSON.stringify({ type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION, features: ["companionUpdateV1"] }));
    let deadline = Date.now() + 5_000;
    while (received.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    connector.requestCompanionUpdate(request);
    const status = { updateId: request.updateId, phase: "promote", state: "running", attempt: request.attempt };
    edgeSocket.send(JSON.stringify({ type: "edge-companion-update-status", protocolVersion: EDGE_PROTOCOL_VERSION, status }));
    deadline = Date.now() + 5_000;
    while ((received.length < 2 || answers.length < 1) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toEqual([
      expect.objectContaining({ type: "connector-ready" }),
      { type: "connector-companion-update", protocolVersion: EDGE_PROTOCOL_VERSION, request },
    ]);
    expect(answers).toEqual([status]);
    controller.abort();
    await runPromise;
  });

  it("authenticates outbound, completes protocol handshake and relays allowlisted HTTP", async () => {
    let observedAuthorization: string | undefined;
    let observedSecretHeader: string | undefined;
    let observedOrigin: string | undefined;
    let observedOpenAiSession: string | undefined;
    let observedOpenAiSubject: string | undefined;
    const localServer = createServer((request, response) => {
      observedAuthorization = request.headers.authorization;
      observedSecretHeader = request.headers["x-edge-secret"] as string | undefined;
      observedOrigin = request.headers.origin;
      observedOpenAiSession = request.headers["x-openai-session"] as string | undefined;
      observedOpenAiSubject = request.headers["x-openai-subject"] as string | undefined;
      response.statusCode = 201;
      response.setHeader("content-type", "application/json");
      response.setHeader("www-authenticate", "Bearer test");
      response.setHeader("x-local-secret", "must-not-leak");
      response.end(JSON.stringify({ ok: true }));
    });
    const localPort = await listen(localServer);
    servers.push({ close: () => stopHttpServer(localServer) });

    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    const connectionPromise = waitForConnection(edgeWss);
    const controller = new AbortController();
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: `http://127.0.0.1:${localPort}/`,
      token: "t".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      heartbeatIntervalMs: 5_000,
    });
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;

    edgeSocket.send(JSON.stringify({
      type: "edge-hello",
      protocolVersion: EDGE_PROTOCOL_VERSION,
    }));
    expect(await waitForMessage(edgeSocket)).toEqual({
      type: "connector-ready",
      protocolVersion: EDGE_PROTOCOL_VERSION,
    });

    edgeSocket.send(JSON.stringify({
      type: "http-request",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      requestId: "request-1",
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: "Bearer mcp-token",
        "content-type": "application/json",
        "x-edge-secret": "must-not-forward",
        origin: "https://chatgpt.com",
        "x-openai-session": "chat-session-1",
        "x-openai-subject": "chat-subject-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      principal: TEST_PRINCIPAL,
    }));

    const response = await waitForMessage(edgeSocket);
    expect(response).toMatchObject({
      type: "http-response",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      requestId: "request-1",
      status: 201,
      body: JSON.stringify({ ok: true }),
    });
    expect(response.headers).toMatchObject({
      "content-type": "application/json",
      "www-authenticate": "Bearer test",
    });
    expect((response.headers as Record<string, string>)["x-local-secret"]).toBeUndefined();
    expect(observedAuthorization).toBeUndefined();
    expect(observedSecretHeader).toBeUndefined();
    expect(observedOrigin).toBe("https://chatgpt.com");
    expect(observedOpenAiSession).toBe("chat-session-1");
    expect(observedOpenAiSubject).toBe("chat-subject-1");

    controller.abort();
    await runPromise;
  });

  it("propagates edge cancellation to the loopback Gateway request", async () => {
    let requestStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { requestStarted = resolve; });
    let responseClosed!: (cancelled: boolean) => void;
    const closedPromise = new Promise<boolean>((resolve) => { responseClosed = resolve; });
    const localServer = createServer((_request: IncomingMessage, response: ServerResponse) => {
      const timer = setTimeout(() => response.end("late"), 10_000);
      response.once("close", () => {
        clearTimeout(timer);
        responseClosed(!response.writableEnded);
      });
      requestStarted();
    });
    const localPort = await listen(localServer);
    servers.push({ close: () => stopHttpServer(localServer) });

    const edgeHttp = createServer();
    const edgeWss = new WebSocketServer({ server: edgeHttp, path: "/connector" });
    const edgePort = await listen(edgeHttp);
    servers.push({ close: () => stopWebSocketServer(edgeWss, edgeHttp) });

    const connectionPromise = waitForConnection(edgeWss);
    const controller = new AbortController();
    const connector = new EdgeConnector({
      edgeUrl: `ws://127.0.0.1:${edgePort}/connector`,
      localBaseUrl: `http://127.0.0.1:${localPort}/`,
      token: "c".repeat(48),
      internalAssertion: TEST_INTERNAL_ASSERTION,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
    });
    const runPromise = connector.run(controller.signal);
    const edgeSocket = await connectionPromise;

    edgeSocket.send(JSON.stringify({ type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION }));
    await waitForMessage(edgeSocket);
    edgeSocket.send(JSON.stringify({
      type: "http-request",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      requestId: "cancel-1",
      method: "POST",
      path: "/mcp",
      headers: { "content-type": "application/json" },
      body: "{}",
      principal: TEST_PRINCIPAL,
    }));
    try {
      // Cancel only after the loopback handler has received the request.
      await startedPromise;
      edgeSocket.send(JSON.stringify({
        type: "http-cancel",
        protocolVersion: EDGE_PROTOCOL_VERSION,
        requestId: "cancel-1",
        reason: "client_disconnected",
      }));
      expect(await closedPromise).toBe(true);
    } finally {
      controller.abort();
      await runPromise;
    }
  });
});

describe("connector-ready runtime identity protocol", () => {
  const runtime = {
    version: 1,
    connectorInstanceId: "11111111-1111-4111-8111-111111111111",
    connectionGeneration: 3,
    processStartedAt: "2026-09-02T12:00:00.000Z",
    catalogContractRevision: "a".repeat(64),
    toolSetRevision: "b".repeat(64),
    toolCount: 61,
    serverVersion: "1.1.0-beta.24-catalog.test",
    nodePid: 1234,
    hostPid: 5678,
  };

  it("accepts legacy connector-ready and preserves a strict runtime identity when present", () => {
    expect(parseConnectorToEdgeMessage(JSON.stringify({
      type: "connector-ready",
      protocolVersion: EDGE_PROTOCOL_VERSION,
    }))).toEqual({
      type: "connector-ready",
      protocolVersion: EDGE_PROTOCOL_VERSION,
    });

    expect(parseConnectorToEdgeMessage(JSON.stringify({
      type: "connector-ready",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      runtime,
    }))).toEqual({
      type: "connector-ready",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      runtime,
    });
  });

  it("rejects malformed runtime identity instead of partially trusting it", () => {
    const malformed = [
      { ...runtime, version: 2 },
      { ...runtime, connectorInstanceId: "" },
      { ...runtime, connectionGeneration: 0 },
      { ...runtime, processStartedAt: "not-a-timestamp" },
      { ...runtime, catalogContractRevision: "short" },
      { ...runtime, toolSetRevision: "short" },
      { ...runtime, toolCount: 0 },
      { ...runtime, serverVersion: "" },
      { ...runtime, nodePid: 0 },
      { ...runtime, hostPid: -1 },
      { ...runtime, extra: "not-allowed" },
    ];

    for (const candidate of malformed) {
      expect(parseConnectorToEdgeMessage(JSON.stringify({
        type: "connector-ready",
        protocolVersion: EDGE_PROTOCOL_VERSION,
        runtime: candidate,
      }))).toBeNull();
    }
  });
});