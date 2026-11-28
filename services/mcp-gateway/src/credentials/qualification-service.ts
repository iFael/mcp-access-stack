import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { CredentialHandoff } from "@vs-code-gpt/local-agent";
import {
  CREDENTIAL_SERVICE_PATH, CREDENTIAL_SERVICE_MAX_FRAME,
  isCredentialTicketId, parseCredentialInput, signCredentialServiceFrame, parseAuthenticatedEdgePrincipal,
  verifyCredentialServiceFrame, type CredentialServiceFrame,
} from "@mcp-access-stack/edge-protocol";

const FIXTURE = "mcp-v3-synthetic-credential-qualification";
const WORKSPACE = "mcp-access-stack";
const PROVIDER = "qualification";
const CONSUMER = "verify-synthetic";
const MAX_NONCES = 4096;
const REPLAY_WINDOW_MS = 60_000;
const MAX_WIRE_BYTES = CREDENTIAL_SERVICE_MAX_FRAME * 2 + 1024;

type Result = { status: number; result: unknown };
function result(status: number, value: unknown): Result { return { status, result: value }; }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string): boolean {
  return Object.keys(value).sort().join(",") === keys;
}

// Qualification only. No provider call, shell, secret export or persistent
// credential storage. The signed owner is also pinned by host configuration.
// The real provider adapter will require durable operation reconciliation.
export function createCredentialQualificationService(options: {
  key: CryptoKey;
  ownerUserId: string;
  now?: () => number;
}) {
  if (!parseAuthenticatedEdgePrincipal({ subject: "credential-owner:" + options.ownerUserId,
    scopes: ["credentials:input"], ownerScope: "owner", userId: options.ownerUserId })) throw Error("invalid_qualification_owner");
  const now = options.now ?? Date.now;
  const broker = new CredentialHandoff([{
    provider: PROVIDER, consumer: CONSUMER,
    execute: async (_binding, secret) => {
      const expected = Buffer.from(FIXTURE);
      try {
        if (!secret.equals(expected)) throw Error("qualification_fixture_mismatch");
      } finally { expected.fill(0); }
    },
  }], now);
  const nonces = new Map<string, number>();
  let closed = false;

  async function dispatch(input: unknown): Promise<CredentialServiceFrame | null> {
    if (closed) return null;
    const frame = await verifyCredentialServiceFrame(options.key, "request", input, now());
    if (!frame || closed) return null;
    const current = now();
    for (const [nonce, expires] of nonces) if (expires < current) nonces.delete(nonce);
    if (Math.abs(current - frame.issuedAt) > 30_000 ||
        nonces.has(frame.nonce) || nonces.size >= MAX_NONCES) return null;
    nonces.set(frame.nonce, current + REPLAY_WINDOW_MS);
    let response: Result;
    try { response = await perform(JSON.parse(frame.body)); }
    catch { response = result(400, { error: "invalid_qualification_request" }); }
    return signCredentialServiceFrame(options.key, "response", JSON.stringify(response), frame.nonce, now());
  }

  async function perform(input: unknown): Promise<Result> {
    if (!record(input) || !exact(input, "command,ownerUserId") || input.ownerUserId !== options.ownerUserId)
      return result(403, { error: "qualification_forbidden" });
    const command = input.command;
    if (!record(command)) return result(400, { error: "invalid_qualification_command" });
    const owner = options.ownerUserId;
    if (command.action === "issue" && exact(command, "action,operationId") && isCredentialTicketId(command.operationId)) {
      const challenge = broker.request({
        ownerUserId: owner, workspaceId: WORKSPACE, provider: PROVIDER,
        consumer: CONSUMER, operationId: command.operationId,
      });
      return challenge ? result(200, { id: challenge.id })
        : result(409, { error: "qualification_operation_unavailable" });
    }
    if ((command.action === "execute" || command.action === "cancel") &&
        exact(command, "action,id") && isCredentialTicketId(command.id)) {
      const ticket = broker.inspectForOwner(owner, command.id);
      if (!ticket) return result(404, { error: "qualification_ticket_unavailable" });
      const state = command.action === "execute"
        ? await broker.execute(ticket.binding, command.id)
        : broker.cancel(ticket.binding, command.id);
      return result(200, { state });
    }
    const parsed = parseCredentialInput(command);
    if (!parsed) return result(400, { error: "invalid_qualification_command" });
    const ticket = broker.inspectForOwner(owner, parsed.id);
    if (!ticket) return result(404, { error: "qualification_ticket_unavailable" });
    if (parsed.action === "inspect") return result(200, ticket);
    const state = broker.submitForOwner(owner, parsed.id, parsed.envelope);
    return result(state === "denied" ? 400 : 200, { state });
  }

  const server = createServer({ maxHeaderSize: 4096 }, (request, response) => {
    void handle(request, response);
  });
  server.maxHeadersCount = 16;
  server.maxConnections = 32;
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const finish = (status: number, body = "") => response.writeHead(status, {
      "content-type": "application/json", "cache-control": "no-store", connection: "close",
    }).end(body);
    if (request.method !== "POST" || request.url !== CREDENTIAL_SERVICE_PATH ||
        request.headers["content-type"] !== "application/json") {
      request.resume(); finish(404); return;
    }
    try {
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const part of request) {
        const chunk = Buffer.from(part as Buffer);
        bytes += chunk.length;
        if (bytes > MAX_WIRE_BYTES) { request.destroy(); return; }
        chunks.push(chunk);
      }
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      const output = await dispatch(value);
      if (!output) { finish(401); return; }
      finish(200, JSON.stringify(output));
    } catch { if (!response.headersSent && !response.destroyed) finish(400); }
  }

  return {
    // No configurable remote bind.
    listen: (port: number) => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") { reject(Error("invalid_listen_address")); return; }
        resolve(address.port);
      });
    }),
    close: async () => {
      closed = true;
      broker.close();
      nonces.clear();
      if (server.listening) {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    },
  };
}
