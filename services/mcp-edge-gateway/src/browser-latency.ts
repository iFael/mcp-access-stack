import { BROWSER_LATENCY_CAPTURE_LIMIT, BROWSER_LATENCY_ID_HEADER, BROWSER_LATENCY_RELAY_HEADER, MAX_EDGE_REQUEST_BODY_BYTES,
  browserLatencyRequestInfo, type BrowserLatencyRequestInfo } from "@mcp-access-stack/edge-protocol";
import { acceptsVm2OpenSse, readBrowserOnlyOpen } from "./control-plane/browser-only-open-sse.js";

type EdgeBrowserRequestInfo = BrowserLatencyRequestInfo & { readonly vm2OpenAbort?: true };

// VM2 read/close terminate at the Edge. Keep their telemetry out of the shared
// protocol barrel, which is also evaluated by the pinned synthetic service.
export const BROWSER_VM2_LATENCY_OPERATIONS = ["browser_vm2_read", "browser_vm2_close"] as const;

export function edgeBrowserLatencyRequestInfo(body: unknown, allowVm2OpenAbort = false): EdgeBrowserRequestInfo {
  try {
    const value = (typeof body === "string" ? JSON.parse(body) : body) as {
      jsonrpc?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } | null;
    } | null;
    const name = value?.method === "tools/call" ? value.params?.name : undefined;
    const vm2Operation = BROWSER_VM2_LATENCY_OPERATIONS.find(operation => operation === name);
    if (vm2Operation) return { operation: vm2Operation };
    const info = browserLatencyRequestInfo(value);
    // Classification only. The DO still authenticates owner, site and launch authority.
    return allowVm2OpenAbort && value?.jsonrpc === "2.0" && name === "browser_open" &&
      readBrowserOnlyOpen(value.params?.arguments) ? { ...info, vm2OpenAbort: true } : info;
  } catch { return { operation: "mcp_http" }; }
}

let admitted = 0;
// Called at the public HTTP boundary. Client-supplied correlation headers are replaced.
export async function measureEdgeMcpRequest(request: Request, dispatch: (request: Request) => Promise<Response>,
  entry?: { monotonic: number; wall: number }, allowVm2AutoOpen = false): Promise<Response> {
  const arrived = entry ?? { monotonic: performance.now(), wall: Date.now() };
  const requestInfo = await requestInfoFor(request, allowVm2AutoOpen && acceptsVm2OpenSse(request));
  const operation = requestInfo.operation;
  if (operation === "mcp_http") return dispatch(requestInfo.vm2OpenAbort
    ? new Request(request, { signal: AbortSignal.any([request.signal]) }) : request);
  const requestId = crypto.randomUUID();
  const captureIndex = admitted < BROWSER_LATENCY_CAPTURE_LIMIT ? ++admitted : undefined;
  const headers = new Headers(request.headers);
  headers.set(BROWSER_LATENCY_ID_HEADER, requestId);
  headers.delete(BROWSER_LATENCY_RELAY_HEADER);
  let response: Response | undefined;
  let mcpCallIdHash: string | undefined;
  try {
    // Workerd needs a fresh dependent signal for the dedicated VM2 read
    // and negotiated automatic B open, not for ordinary Lane A opens.
    const forwarded = operation === "browser_vm2_read" || requestInfo.vm2OpenAbort
      ? new Request(request, { headers, signal: AbortSignal.any([request.signal]) })
      : new Request(request, { headers });
    const dispatched = dispatch(forwarded);
    const mcpCallIdHashPromise = captureIndex !== undefined && requestInfo.jsonRpcId !== undefined
      ? hashMcpCallId(request.headers.get("mcp-session-id"), requestInfo.jsonRpcId) : undefined;
    if (mcpCallIdHashPromise) {
      [response, mcpCallIdHash] = await Promise.all([dispatched, mcpCallIdHashPromise]);
    } else {
      response = await dispatched;
    }
    return response;
  } finally {
    if (captureIndex !== undefined) {
      const event = { event: "browser_latency", layer: "edge", requestId, ...(mcpCallIdHash ? { mcpCallIdHash } : {}),
        operation, stage: "terminal", outcome: request.signal.aborted ? "cancelled" : response?.ok ? "success" : "error",
        captureIndex, captureLimit: BROWSER_LATENCY_CAPTURE_LIMIT, startedAt: arrived.wall, endedAt: Date.now(),
        durationMs: Math.max(0, Math.round((performance.now() - arrived.monotonic) * 1000) / 1000),
        ...(response ? { responseStatus: response.status } : {}) };
      try { console.log(JSON.stringify(event)); } catch { /* Diagnostics must not alter execution. */ }
    }
  }
}

// Inspect a bounded clone so the existing dispatcher still owns the original body.
// Malformed/oversized input is handled by the existing request path, not diagnostics.
async function requestInfoFor(request: Request, allowVm2OpenAbort: boolean): Promise<EdgeBrowserRequestInfo> {
  if (request.method !== "POST" || !request.body) return { operation: "mcp_http" };
  const reader = request.clone().body!.getReader();
  const decoder = new TextDecoder();
  let size = 0, body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return edgeBrowserLatencyRequestInfo(body + decoder.decode(), allowVm2OpenAbort);
      size += value.byteLength;
      if (size > MAX_EDGE_REQUEST_BODY_BYTES) return { operation: "mcp_http" };
      body += decoder.decode(value, { stream: true });
    }
  } catch { return { operation: "mcp_http" }; }
  finally {
    // Awaiting cancellation of one branch of a tee can block the other branch.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function hashMcpCallId(sessionId: string | null, jsonRpcId: string | number): Promise<string | undefined> {
  if (!sessionId || sessionId.length > 512) return undefined;
  try {
    const encoder = new TextEncoder();
    if (encoder.encode(sessionId).byteLength > 512) return undefined;
    const material = JSON.stringify(["mcp-browser-call:v1", sessionId, typeof jsonRpcId, jsonRpcId]);
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(material));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { return undefined; }
}
