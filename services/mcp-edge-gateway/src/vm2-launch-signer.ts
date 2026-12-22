import { canonicalVm2LaunchIntent } from "@vs-code-gpt/shared/browser-only-launch-contract";
import {
  currentVm2LaunchRequest, exactVm2Keys, exactVm2LaunchEvidence, matchesVm2LaunchPrivateToken,
  readVm2PrivateRequest, signerUrl, vm2PrivateReply, type Vm2LaunchSignRequest,
} from "./control-plane/vm2-launch-authority-protocol.js";

type SignerEnv = {
  MCP_VM2_LAUNCH_SIGNER_TOKEN?: string;
  MCP_VM2_LAUNCH_AUTHORITY_TOKEN?: string;
  MCP_VM2_LAUNCH_SIGNER_POLICY?: string;
  MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX?: string;
  MCP_VM2_LAUNCH_AUTHORITY?: {readReservedLaunch(body: Vm2LaunchSignRequest, token: string): Promise<unknown>};
};
const SPKI = /^302a300506032b6570032100[a-f0-9]{64}$/u;
const PKCS8 = /^[a-f0-9]{96}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const encoder = new TextEncoder();
const unhex = (s: string) => Uint8Array.from(s.match(/../gu)!, p => Number.parseInt(p,16));
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2,"0")).join("");

function policyFor(env: SignerEnv, body: Vm2LaunchSignRequest) {
  const raw = env.MCP_VM2_LAUNCH_SIGNER_POLICY;
  if (typeof raw !== "string" || raw.length > 4096) return null;
  const value: unknown = JSON.parse(raw);
  if (JSON.stringify(value) !== raw || !exactVm2Keys(value, ["version","enabled","policyRevision","binding","issuerSpkiHex","issuerSpkiSha256",
    "notBeforeAtMs","expiresAtMs"]) || value.version !== 1 || value.enabled !== true ||
    value.policyRevision !== body.intent.policyRevision ||
    JSON.stringify(value.binding) !== JSON.stringify(body.intent.binding) ||
    typeof value.issuerSpkiHex !== "string" || !SPKI.test(value.issuerSpkiHex) ||
    typeof value.issuerSpkiSha256 !== "string" || !SHA.test(value.issuerSpkiSha256) ||
    typeof value.notBeforeAtMs !== "number" || !Number.isSafeInteger(value.notBeforeAtMs) ||
    typeof value.expiresAtMs !== "number" || !Number.isSafeInteger(value.expiresAtMs) ||
    value.notBeforeAtMs > body.intent.issuedAtMs || value.expiresAtMs < body.intent.expiresAtMs) return null;
  return {spki: unhex(value.issuerSpkiHex), fingerprint: value.issuerSpkiSha256};
}

async function observe(
  authority: NonNullable<SignerEnv["MCP_VM2_LAUNCH_AUTHORITY"]>, body: Vm2LaunchSignRequest, token: string, end: number,
) {
  if (Date.now() >= end) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value: unknown = await Promise.race([authority.readReservedLaunch(body,token),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0,end-Date.now())); })]);
    return Date.now() < end && exactVm2LaunchEvidence(value,body);
  } finally { clearTimeout(timer); }
}

export default {
  async fetch(request: Request, env: SignerEnv): Promise<Response> {
    let privateBytes: Uint8Array<ArrayBuffer> | undefined;
    try {
      const end = Date.now() + 5_000;
      const body = await readVm2PrivateRequest(request, signerUrl, env.MCP_VM2_LAUNCH_SIGNER_TOKEN);
      if (!body) return vm2PrivateReply();
      const policy = policyFor(env,body);
      const token = env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
      const authority = env.MCP_VM2_LAUNCH_AUTHORITY;
      const keyHex = env.MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX;
      const current = () => !request.signal.aborted && Date.now() < end && currentVm2LaunchRequest(body);
      if (!policy || typeof token !== "string" || !matchesVm2LaunchPrivateToken(token,token) ||
          token === env.MCP_VM2_LAUNCH_SIGNER_TOKEN || !authority || typeof authority.readReservedLaunch !== "function" ||
          typeof keyHex !== "string" || !PKCS8.test(keyHex) || !current() ||
          !await observe(authority,body,token,end) || !current()) return vm2PrivateReply();
      if (hex(await crypto.subtle.digest("SHA-256",policy.spki)) !== policy.fingerprint) return vm2PrivateReply();
      privateBytes = unhex(keyHex);
      const key = await crypto.subtle.importKey("pkcs8",privateBytes,"Ed25519",false,["sign"]);
      privateBytes.fill(0);
      const publicKey = await crypto.subtle.importKey("spki",policy.spki,"Ed25519",false,["verify"]);
      const canonical = canonicalVm2LaunchIntent(body.intent);
      if (canonical === null || !current()) return vm2PrivateReply();
      const message = encoder.encode(canonical);
      const signature = await crypto.subtle.sign("Ed25519",key,message);
      if (signature.byteLength !== 64 || !await crypto.subtle.verify("Ed25519",publicKey,signature,message) ||
          !current() || !await observe(authority,body,token,end) || !current()) return vm2PrivateReply();
      return vm2PrivateReply({signature:hex(signature)},200);
    } catch { return vm2PrivateReply(); }
    finally { privateBytes?.fill(0); }
  },
};
