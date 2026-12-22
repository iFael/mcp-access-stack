import { createHash, randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  NATIVE_BROWSER_PROVIDER_TOOLS, isNativeBrowserProviderToolCall,
} from "@mcp-access-stack/edge-protocol/browser-provider-tools";
import { registerBrowserTools, type BrowserExecutor } from "@vs-code-gpt/shared";
import { createGatewayOperationContextFactory, McpOperationRegistry } from "../mcp/operation-registry.js";
import type { NativeBrowserProviderPeerContext } from "./native-browser-provider-peer.js";

export type NativeBrowserProviderDispatchOptions = Readonly<{
  browser: BrowserExecutor;
  ownerUserId: string;
  requiredScope: string;
  lifetime: AbortSignal;
  isCurrent(): boolean;
}>;

/** Use the same MCP SDK registration, validation, operation deadline, owner
 * scope, result shaping and BrowserExecutor as the native Gateway route. This
 * adapter has no network, shell, repository or arbitrary method capability. */
export function createNativeBrowserProviderDispatch(options: NativeBrowserProviderDispatchOptions):
  NativeBrowserProviderPeerContext["dispatch"] {
  const registry = new McpOperationRegistry();
  return async (body,principal,requestSignal,trustedContext)=>{
    function current() {
      return !options.lifetime.aborted && !requestSignal.aborted && options.isCurrent();
    }
    if (!current() || principal.ownerScope !== "owner" || principal.userId !== options.ownerUserId ||
        principal.subject !== "user:" + options.ownerUserId || !principal.scopes.includes(options.requiredScope) ||
        !isNativeBrowserProviderToolCall(body)) throw new Error("native_browser_forbidden");
    const request = JSONRPCRequestSchema.parse(JSON.parse(body));
    const requestId = randomUUID();
    const ownerScope = "user:" + options.ownerUserId;
    const principalKey = "identity:" + createHash("sha256").update(principal.subject + ":edge-control-plane").digest("hex");
    const mcpSessionId = trustedContext?.mcpSessionId;
    if (mcpSessionId !== undefined && !/^[\x21-\x7e]{1,256}$/u.test(mcpSessionId)) throw new Error("invalid_session");
    const operationScopeKey = mcpSessionId === undefined ? requestId : "mcp-session:" +
      createHash("sha256").update(JSON.stringify([principalKey,mcpSessionId])).digest("hex");
    const signal = AbortSignal.any([options.lifetime,requestSignal]);
    const server = new McpServer({name:"native-vm2-browser",version:"1"}, {capabilities:{tools:{}}});
    registerBrowserTools(server,options.browser,{
      includeTools:NATIVE_BROWSER_PROVIDER_TOOLS,
      operationContextFactory:createGatewayOperationContextFactory({
        registry,principalKey,operationScopeKey,cancellationScopeKey:requestId,
        ownerScopeKey:ownerScope,requestLifecycleId:requestId,requestSignal:signal,
      }),
    });
    let response!: (msg: JSONRPCMessage) => void;
    let reject!: (reason: Error) => void;
    const outcome = new Promise<JSONRPCMessage>((resolve,fail)=>{response=resolve;reject=fail;});
    // One local SDK transport for the one previously admitted native request.
    // Only its exact response can settle the operation, never notifications.
    const transport: Transport = {
      async start() {},
      async send(message) {
        if ("id" in message && message.id === request.id && ("result" in message || "error" in message))
          response(message);
      },
      async close() { transport.onclose?.(); },
    };
    // Attach a rejection handler before any await: cancellation can happen during connect.
    void outcome.catch(()=>undefined);
    const abort=()=>reject(new Error("native_browser_cancelled"));
    signal.addEventListener("abort",abort,{once:true});
    if (signal.aborted) abort();
    try {
      await server.connect(transport);
      if (!current() || !transport.onmessage) throw new Error("native_browser_forbidden");
      transport.onmessage(request,{authInfo:{
        token:"edge-trusted", clientId:"edge-control-plane", scopes:[...principal.scopes],
        extra:{subject:principal.subject,ownerScope:principal.ownerScope,userId:principal.userId},
      }});
      const reply = await outcome;
      if (!current()) throw new Error("native_browser_cancelled");
      return {status:200,body:JSON.stringify(reply)};
    } finally {
      signal.removeEventListener("abort",abort);
      await server.close().catch(()=>undefined);
    }
  };
}
