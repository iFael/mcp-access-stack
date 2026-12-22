import { WorkerEntrypoint } from "cloudflare:workers";
import type { EdgeGatewayEnv } from "./mcp-session.js";
import { EDGE_SESSION_NAME } from "./protocol.js";
import {
  authorityUrl, currentVm2LaunchRequest, exactVm2LaunchEvidence, makeVm2LaunchRequest,
  matchesVm2LaunchPrivateToken, readVm2LaunchSignRequest, type Vm2LaunchReservedEvidence,
} from "./control-plane/vm2-launch-authority-protocol.js";

// Export as a named entrypoint only. The public Worker explicitly rejects the private path.
export class Vm2LaunchAuthority extends WorkerEntrypoint<EdgeGatewayEnv & {MCP_VM2_LAUNCH_AUTHORITY_TOKEN?: string}> {
  async readReservedLaunch(payload: unknown, suppliedToken: unknown): Promise<Vm2LaunchReservedEvidence | null> {
    const token = this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if (typeof token !== "string" || !matchesVm2LaunchPrivateToken(suppliedToken, token)) return null;
    try {
      const body = await readVm2LaunchSignRequest(payload);
      if (!body || !currentVm2LaunchRequest(body)) return null;
      const stub = this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME));
      const response = await stub.fetch(makeVm2LaunchRequest(authorityUrl, token, body, AbortSignal.timeout(3_000)));
      if (response.status !== 200 || !currentVm2LaunchRequest(body)) return null;
      const value: unknown = await response.json();
      return currentVm2LaunchRequest(body) && exactVm2LaunchEvidence(value,body) ? value : null;
    } catch { return null; }
  }
}
