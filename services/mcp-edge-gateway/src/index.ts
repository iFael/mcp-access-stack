import { measureEdgeMcpRequest } from "./browser-latency.js";
import { requestsObservation, observationChallenge, observationDenied } from "./control-plane/vm1-session-pilot.js";
import { McpSession, type EdgeGatewayEnv } from "./mcp-session.js";
import { createEdgeHealthStatus } from "./health.js";
import { BROWSER_ONLY_ENROLLMENT_PATH, readBrowserOnlyEnrollmentRoutePolicy } from "./control-plane/browser-only-enrollment-route.js";
import { BROWSER_ONLY_DESKTOP_SETUP_PATH } from "./control-plane/browser-only-desktop-route.js";
import { acceptsBrowserOnlyDesktopSetup, readBrowserOnlyDesktopOrigin } from "./control-plane/browser-only-desktop-setup-page.js";
import { authorizeReceiptReader, RECEIPT_READER_PATH } from "./control-plane/receipt-reader.js";
import {
  EDGE_SESSION_NAME,
  browserOnlyConnectorUnavailable,
  classifyConnectorIngress,
  connectorTokenMatches,
  decideConnectorAdmission,
  isAllowedEdgeRequest,
  jsonResponse,
} from "./protocol.js";

import { authorizeBrowserOnlyWire, classifyBrowserOnlyWire, createDeploymentBrowserOnlyIngress,
  type BrowserOnlyProtectedWireGate } from "./control-plane/browser-only-wire.js";
import { createBrowserOnlyAttachDiagnostic } from "./control-plane/browser-only-attach-diagnostic.js";

import { authorizeBrowserOnlyLaunchRelay, isBrowserOnlyLaunchRelayRequest } from "./control-plane/browser-only-launch-relay.js";
import { authorizeNativeVm2RotationReceipt, isNativeVm2RotationReceiptRequest,
  authorizeNativeArtifactAcquire, isNativeArtifactAcquireRequest,authorizeNativeRecoveryMetadataReceipt,isNativeRecoveryMetadataReceiptRequest } from "./control-plane/native-browser-rotation-receipt.js";

export { McpSession };
export { Vm2LaunchAuthority } from "./vm2-launch-authority.js";

export function createEdgeWorker(browserOnlyGate?: BrowserOnlyProtectedWireGate) {
  return {
    fetch(request: Request, env: EdgeGatewayEnv): Promise<Response> {
      return fetchEdgeRequest(request, env, browserOnlyGate);
    },
  } satisfies ExportedHandler<EdgeGatewayEnv>;
}

export default createEdgeWorker();

async function fetchEdgeRequest(request: Request, env: EdgeGatewayEnv, browserOnlyGate?: BrowserOnlyProtectedWireGate): Promise<Response> {
    // Keep the one-use upgrade out of generic MCP, telemetry and connector routing.
    if (requestsObservation(request)) {
      if (!observationChallenge(request, env)) return observationDenied();
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    const latencyEntry = { monotonic: performance.now(), wall: Date.now() };
    const url = new URL(request.url);
    if (url.pathname === "/v3/recovery-reserved" || url.pathname === "/v3/recovery-placement" || url.pathname === "/v1/reserved" || url.pathname === "/v1/install-off-reserved" ||
        url.pathname === "/v1/acquire-artifact-reserved" || url.pathname === "/v1/prepare-off-grant-reserved" || url.pathname === "/v1/native-signer-rotation") {
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    if(isNativeRecoveryMetadataReceiptRequest(request)){
      if(!await authorizeNativeRecoveryMetadataReceipt(request.clone(),env))
        return new Response(null,{status:404,headers:{"cache-control":"no-store"}});
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (isNativeArtifactAcquireRequest(request)) {
      // Exact protected producer audience. Do not give this request to
      // telemetry, generic browser routing or the install authority.
      if(!await authorizeNativeArtifactAcquire(request.clone(),env))
        return new Response(null,{status:404,headers:{"cache-control":"no-store"}});
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (isNativeVm2RotationReceiptRequest(request)) {
      if (!await authorizeNativeVm2RotationReceipt(request.clone(), env)) {
        return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
      }
      // The singleton verifies the OIDC proof independently and owns nonce,
      // journal, native consent and exact root OFF evidence consumption.
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (isBrowserOnlyLaunchRelayRequest(request)) {
      if (!(await authorizeBrowserOnlyLaunchRelay(request, env))) {
        return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
      }
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (url.pathname === BROWSER_ONLY_DESKTOP_SETUP_PATH) {
      if (!acceptsBrowserOnlyDesktopSetup(request, readBrowserOnlyDesktopOrigin(env))) {
        return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
      }
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (url.pathname === BROWSER_ONLY_ENROLLMENT_PATH) {
      const config = readBrowserOnlyEnrollmentRoutePolicy(env);
      if (!config || url.origin !== config.policy.slot.origin || request.signal.aborted) {
        return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
      }
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (url.pathname === RECEIPT_READER_PATH) {
      const auth = await authorizeReceiptReader(request, env);
      if (auth instanceof Response) return auth;
      if (env.MCP_EDGE_ENABLED !== "true") return jsonResponse({error:"receipt_reader_unavailable"},503);
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    // Authenticate inspection before resolving the Durable Object.
    if (url.pathname === "/_internal/contract-rollout/status" && request.method === "GET") {
      const expectedToken = env.MCP_CONTRACT_PREPARE_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "contract_preparation_auth_not_configured" }, 503);
      if (expectedToken === env.MCP_CONNECTOR_TOKEN || expectedToken === env.MCP_OWNER_TOKEN) {
        return jsonResponse({ error: "contract_preparation_auth_not_isolated" }, 503);
      }
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": "Bearer", "cache-control": "no-store" },
        });
      }
      const inspector = env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME));
      const result = JSON.parse(await inspector.inspectContractRollout()) as {
        status: number;
        body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }

    if (url.pathname === "/_internal/contract-rollout/replace-candidate" && request.method === "POST") {
      const expectedToken = env.MCP_CONTRACT_PREPARE_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "contract_preparation_auth_not_configured" }, 503);
      if (expectedToken === env.MCP_CONNECTOR_TOKEN || expectedToken === env.MCP_OWNER_TOKEN) {
        return jsonResponse({ error: "contract_preparation_auth_not_isolated" }, 503);
      }
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, {
          status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" },
        });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_candidate_replacement_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "candidate_replacement_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_candidate_replacement" }, 400);
      }
      const result = JSON.parse(await env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).replaceContractCandidate(input)) as {
        status: number; body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }

    if (url.pathname === "/connector") {
      const intent = classifyBrowserOnlyWire(request, url);
      if (intent.kind !== "unmarked") {
        // A marked request never goes through legacy bearer verification.
        const gate = browserOnlyGate ?? createDeploymentBrowserOnlyIngress(env, { stage: "worker" })?.gate;
        if (intent.kind !== "issue" && intent.kind !== "attach") return browserOnlyConnectorUnavailable();
        const trace=env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"&&intent.kind==="attach"?
          createBrowserOnlyAttachDiagnostic("worker",request.signal):undefined;
        try {
          const policy=await authorizeBrowserOnlyWire(gate,request,url,env,"worker",intent.kind,()=>trace?.mark("credential"));
          if(!policy)return browserOnlyConnectorUnavailable();
          if(!trace)return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
          trace.mark("forward");
          const response=await env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
          if(response.status===101)trace.mark("socket");
          return response;
        } finally {
          trace?.finish();
        }
      }
      if (classifyConnectorIngress(request, url) !== "legacy-primary") return browserOnlyConnectorUnavailable();
      const admission = await decideConnectorAdmission({
        role: "primary",
        authorization: request.headers.get("authorization"),
        expectedToken: env.MCP_CONNECTOR_TOKEN,
      });
      if (admission.kind !== "primary") return admission.response;
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }

    const sessionId = env.MCP_SESSION.idFromName(EDGE_SESSION_NAME);
    const session = env.MCP_SESSION.get(sessionId);

    if (url.pathname === "/health" && request.method === "GET") {
      const health = createEdgeHealthStatus(
        env.MCP_EDGE_ENABLED === "true",
        await session.getStatus(),
      );
      return jsonResponse(health.body, health.statusCode);
    }

    if (url.pathname === "/_internal/session-diagnostics" && request.method === "GET") {
      const expectedToken = env.MCP_CONNECTOR_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "connector_auth_not_configured" }, 503);
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } });
      }
      const result = JSON.parse(await session.getSessionDiagnostics()) as { version: 1; events: unknown[] };
      const runtimeTelemetry = await session.getRuntimeTelemetry();
      return jsonResponse({ ...result, runtimeTelemetry });
    }
    if (url.pathname === "/_internal/contract-rollout/bootstrap" && request.method === "POST") {
      const expectedToken = env.MCP_CONTRACT_PREPARE_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "contract_preparation_auth_not_configured" }, 503);
      if (expectedToken === env.MCP_CONNECTOR_TOKEN || expectedToken === env.MCP_OWNER_TOKEN) {
        return jsonResponse({ error: "contract_preparation_auth_not_isolated" }, 503);
      }
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, {
          status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" },
        });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_contract_bootstrap_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "contract_bootstrap_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_contract_bootstrap" }, 400);
      }
      const result = JSON.parse(await session.bootstrapContractRollout(input)) as {
        status: number; body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }
    if (url.pathname === "/_internal/contract-rollout/prepare" && request.method === "POST") {
      const expectedToken = env.MCP_CONTRACT_PREPARE_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "contract_preparation_auth_not_configured" }, 503);
      if (expectedToken === env.MCP_CONNECTOR_TOKEN || expectedToken === env.MCP_OWNER_TOKEN) {
        return jsonResponse({ error: "contract_preparation_auth_not_isolated" }, 503);
      }
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_contract_preparation_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "contract_preparation_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_contract_preparation" }, 400);
      }
      const result = JSON.parse(await session.prepareContractRollout(input)) as {
        status: number;
        body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }
    if (url.pathname === "/_internal/contract-rollout/promote" && request.method === "POST") {
      const expectedToken = env.MCP_CONNECTOR_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "connector_auth_not_configured" }, 503);
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_contract_promotion_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "contract_promotion_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_contract_promotion" }, 400);
      }
      const result = JSON.parse(await session.promoteContractRollout(input)) as {
        status: number;
        body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }
    if (url.pathname === "/_internal/contract-rollout/rollback" && request.method === "POST") {
      const expectedToken = env.MCP_CONNECTOR_TOKEN;
      if (!expectedToken) return jsonResponse({ error: "connector_auth_not_configured" }, 503);
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_contract_rollback_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "contract_rollback_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_contract_rollback" }, 400);
      }
      const result = JSON.parse(await session.rollbackContractRollout(input)) as {
        status: number;
        body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }
    if (url.pathname === "/_internal/single-user/migrate" && request.method === "POST") {
      const expectedToken = env.MCP_OWNER_TOKEN?.trim();
      if (!expectedToken) return jsonResponse({ error: "single_user_migration_not_configured" }, 503);
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": "Bearer", "cache-control": "no-store" },
        });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_single_user_migration_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "single_user_migration_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_single_user_migration" }, 400);
      }
      const result = JSON.parse(await session.migrateSingleUserIdentity(input)) as {
        status: number;
        body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }

    if (url.pathname === "/_internal/owner-oauth/recover-access" && request.method === "POST") {
      const expectedToken = env.MCP_OWNER_TOKEN?.trim();
      if (!expectedToken) return jsonResponse({ error: "owner_recovery_not_configured" }, 503);
      if (!(await connectorTokenMatches(request.headers.get("authorization"), expectedToken))) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": "Bearer", "cache-control": "no-store" },
        });
      }
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "invalid_owner_recovery_content_type" }, 415);
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) {
        return jsonResponse({ error: "owner_recovery_too_large" }, 413);
      }
      let input: unknown;
      try { input = JSON.parse(body) as unknown; } catch {
        return jsonResponse({ error: "invalid_owner_recovery" }, 400);
      }
      const result = JSON.parse(await session.recoverOwnerAccess(input)) as {
        status: number;
        body: Record<string, unknown>;
      };
      return jsonResponse(result.body, result.status);
    }

    if (url.pathname === "/companion") {
      if (env.MCP_EDGE_ENABLED !== "true") {
        return jsonResponse({ error: "edge_not_enabled" }, 503);
      }
      return session.fetch(request);
    }

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/devices")) {
      if (env.MCP_EDGE_ENABLED !== "true") {
        return jsonResponse({ error: "edge_not_enabled" }, 503);
      }
      return session.fetch(request);
    }

    if (url.pathname.startsWith("/viewer/")) {
      if (env.MCP_EDGE_ENABLED !== "true") {
        return jsonResponse({ error: "edge_not_enabled" }, 503);
      }
      return session.fetch(request);
    }

    // The credential handoff path is reserved for the authenticated internal relay.
    if (url.pathname === "/_credentials/handoff" || url.pathname === "/_credentials/enroll") return jsonResponse({ error: "not_found" }, 404);
    const path = `${url.pathname}${url.search}`;
    if (isAllowedEdgeRequest(request.method, path)) {
      if (env.MCP_EDGE_ENABLED !== "true") {
        return jsonResponse({ error: "edge_not_enabled" }, 503);
      }
      return url.pathname === "/mcp" ? measureEdgeMcpRequest(request, r => session.fetch(r), latencyEntry,
        env.MCP_VM2_LAUNCH_RELAY_ENABLED === "true" && !!env.MCP_VM2_LAUNCH_SIGNER) : session.fetch(request);
    }

    return jsonResponse({ error: "not_found" }, 404);
}
