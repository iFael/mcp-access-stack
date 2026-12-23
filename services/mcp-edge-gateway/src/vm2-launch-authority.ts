import { WorkerEntrypoint } from "cloudflare:workers";
import type { EdgeGatewayEnv } from "./mcp-session.js";
import { EDGE_SESSION_NAME } from "./protocol.js";
import {
  authorityUrl, currentVm2LaunchRequest, exactVm2LaunchEvidence, makeVm2LaunchRequest,
  matchesVm2LaunchPrivateToken, readVm2LaunchSignRequest, type Vm2LaunchReservedEvidence,
  readReservedVm2OffInstallThroughStub,type Vm2OffInstallReservedEvidence,
  readReservedVm2OffAcquireThroughStub,type Vm2OffAcquireReservedEvidence,
  readReservedVm2OffPrepareThroughStub,type Vm2OffPrepareReservedEvidence,readNativeSignerRotationThroughStub,
  readReservedVm2RecoveryLaunchThroughStub,readVm2RecoverySignerPlacementThroughStub,
} from "./control-plane/vm2-launch-authority-protocol.js";

// Export as a named entrypoint only. The public Worker explicitly rejects the private path.
export class Vm2LaunchAuthority extends WorkerEntrypoint<EdgeGatewayEnv & {MCP_VM2_LAUNCH_AUTHORITY_TOKEN?: string}> {
  async readReservedRecoveryLaunch(payload:unknown,suppliedToken:unknown){
    const token=this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if(typeof token!=="string"||!matchesVm2LaunchPrivateToken(suppliedToken,token))return null;
    try{return await readReservedVm2RecoveryLaunchThroughStub(this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)),token,payload,AbortSignal.timeout(3000));}catch{return null;}
  }
  async readRecoverySignerPlacement(payload:unknown,suppliedToken:unknown){
    const token=this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if(typeof token!=="string"||!matchesVm2LaunchPrivateToken(suppliedToken,token))return null;
    try{return await readVm2RecoverySignerPlacementThroughStub(this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)),token,payload,AbortSignal.timeout(3000));}catch{return null;}
  }
  async readNativeSignerRotation(payload:unknown,suppliedToken:unknown):Promise<unknown>{
    const token=this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if(typeof token!=="string"||!matchesVm2LaunchPrivateToken(suppliedToken,token))return null;
    try{return await readNativeSignerRotationThroughStub(this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)),
      token,payload,AbortSignal.timeout(3000));}catch{return null;}
  }
  async readReservedOffPrepare(payload:unknown,suppliedToken:unknown):Promise<Vm2OffPrepareReservedEvidence|null>{
    const token=this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if(typeof token!=="string"||!matchesVm2LaunchPrivateToken(suppliedToken,token))return null;
    try{const stub=this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME));
      return await readReservedVm2OffPrepareThroughStub(stub,token,payload,AbortSignal.timeout(3000));}catch{return null;}
  }
  async readReservedOffAcquire(payload:unknown,suppliedToken:unknown):Promise<Vm2OffAcquireReservedEvidence|null>{
    const token=this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if(typeof token!=="string"||!matchesVm2LaunchPrivateToken(suppliedToken,token))return null;
    try{const stub=this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME));
      return await readReservedVm2OffAcquireThroughStub(stub,token,payload,AbortSignal.timeout(3000));}catch{return null;}
  }
  async readReservedOffInstall(payload:unknown,suppliedToken:unknown):Promise<Vm2OffInstallReservedEvidence|null>{
    const token=this.env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
    if(typeof token!=="string"||!matchesVm2LaunchPrivateToken(suppliedToken,token))return null;
    try{
      const stub=this.env.MCP_SESSION.get(this.env.MCP_SESSION.idFromName(EDGE_SESSION_NAME));
      return await readReservedVm2OffInstallThroughStub(stub,token,payload,AbortSignal.timeout(3000));
    }catch{return null;}
  }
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
