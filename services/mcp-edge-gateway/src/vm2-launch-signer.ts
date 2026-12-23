import { canonicalVm2LaunchIntent,canonicalVm2OffInstallIntent,canonicalVm2OffAcquirePlan,canonicalVm2OffPrepareIntent,canonicalVm2RecoveryLaunchIntent } from "@vs-code-gpt/shared/browser-only-launch-contract";
import {
  currentVm2LaunchRequest, exactVm2Keys, exactVm2LaunchEvidence, matchesVm2LaunchPrivateToken,
  readVm2PrivateRequest, signerUrl, vm2PrivateReply, type Vm2LaunchSignRequest,
  readVm2OffInstallPrivateRequest,currentVm2OffInstallRequest,exactVm2OffInstallEvidence,offInstallSignerUrl,type Vm2OffInstallSignRequest,
  readVm2OffAcquirePrivateRequest,currentVm2OffAcquireRequest,exactVm2OffAcquireEvidence,offAcquireSignerUrl,type Vm2OffAcquireSignRequest,
  readVm2OffPreparePrivateRequest,currentVm2OffPrepareRequest,exactVm2OffPrepareEvidence,offPrepareSignerUrl,type Vm2OffPrepareSignRequest,
  readNativeSignerRotationRequest,nativeSignerRotationEvidence,type NativeSignerRotationRequest,
  readVm2RecoveryPrivateRequest,currentVm2RecoveryRequest,exactVm2RecoveryEvidence,recoverySignerUrl,type Vm2RecoveryLaunchSignRequest,
  readVm2RecoverySignerPlacementRequest,vm2RecoverySignerPlacementEvidence,type Vm2RecoverySignerPlacementRequest,
} from "./control-plane/vm2-launch-authority-protocol.js";

type SignerEnv = {
  MCP_VM2_LAUNCH_SIGNER_TOKEN?: string;
  MCP_VM2_LAUNCH_AUTHORITY_TOKEN?: string;
  MCP_VM2_LAUNCH_SIGNER_POLICY?: string;
  MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX?: string;
  MCP_VM2_OFF_INSTALL_SIGNING_ENABLED?:string;
  MCP_VM2_OFF_ACQUIRE_SIGNING_ENABLED?:string;
  MCP_VM2_OFF_PREPARE_SIGNING_ENABLED?:string;
  MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED?:string;
  MCP_VM2_NATIVE_RECOVERY_SIGNING_ENABLED?:string;
  MCP_VM2_LAUNCH_AUTHORITY?: {readReservedLaunch(body: Vm2LaunchSignRequest, token: string): Promise<unknown>;
    readReservedOffInstall?(body:Vm2OffInstallSignRequest,token:string):Promise<unknown>;
    readReservedOffAcquire?(body:Vm2OffAcquireSignRequest,token:string):Promise<unknown>;
    readReservedOffPrepare?(body:Vm2OffPrepareSignRequest,token:string):Promise<unknown>;
    readReservedRecoveryLaunch?(body:Vm2RecoveryLaunchSignRequest,token:string):Promise<unknown>;
    readRecoverySignerPlacement?(body:Vm2RecoverySignerPlacementRequest,token:string):Promise<unknown>;
    readNativeSignerRotation?(body:NativeSignerRotationRequest,token:string):Promise<unknown>};
};
const SPKI = /^302a300506032b6570032100[a-f0-9]{64}$/u;
const PKCS8 = /^[a-f0-9]{96}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const encoder = new TextEncoder();
const unhex = (s: string) => Uint8Array.from(s.match(/../gu)!, p => Number.parseInt(p,16));
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2,"0")).join("");

function policyFor(env: SignerEnv, body: Vm2LaunchSignRequest|Vm2RecoveryLaunchSignRequest) {
  const raw = env.MCP_VM2_LAUNCH_SIGNER_POLICY;
  if (typeof raw !== "string" || raw.length > 4096) return null;
  const value: unknown = JSON.parse(raw);
  const v1 = body.intent.version === 1;
  const keys = ["version","enabled","policyRevision","binding","issuerSpkiHex","issuerSpkiSha256","notBeforeAtMs"];
  if (v1) keys.push("expiresAtMs");
  if (JSON.stringify(value) !== raw || !exactVm2Keys(value, keys) ||
    value.version !== (body.intent.version===3?2:body.intent.version) || value.enabled !== true ||
    value.policyRevision !== body.intent.policyRevision ||
    typeof value.issuerSpkiHex !== "string" || !SPKI.test(value.issuerSpkiHex) ||
    typeof value.issuerSpkiSha256 !== "string" || !SHA.test(value.issuerSpkiSha256) ||
    typeof value.notBeforeAtMs !== "number" || !Number.isSafeInteger(value.notBeforeAtMs) ||
    value.notBeforeAtMs <= 0 || value.notBeforeAtMs > body.intent.issuedAtMs ||
    (v1 && (typeof value.expiresAtMs !== "number" || !Number.isSafeInteger(value.expiresAtMs) ||
      value.expiresAtMs < body.intent.expiresAtMs))) return null;
  let rotation:NativeSignerRotationRequest|null=null;
  if(body.intent.version!==3&&JSON.stringify(value.binding)!==JSON.stringify(body.intent.binding)){
    if(body.intent.version!==2||env.MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED!=="true")return null;
    rotation=readNativeSignerRotationRequest({genesisBinding:value.binding,targetBinding:body.intent.binding,
      policyRevision:value.policyRevision,notBeforeAtMs:value.notBeforeAtMs});
    if(!rotation)return null;
  }
  return {spki:unhex(value.issuerSpkiHex),fingerprint:value.issuerSpkiSha256,rotation,raw,
    genesisBinding:value.binding,notBeforeAtMs:value.notBeforeAtMs};
}
function rotationObserver(env:SignerEnv,policy:NonNullable<ReturnType<typeof policyFor>>,end:number){
  let previous:string|undefined;
  return async()=>{
    if(Date.now()>=end||env.MCP_VM2_LAUNCH_SIGNER_POLICY!==policy.raw)return false;
    if(!policy.rotation)return true;
    const request=policy.rotation;
    if(env.MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED!=="true"||!env.MCP_VM2_LAUNCH_AUTHORITY?.readNativeSignerRotation||
      !env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN)return false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const result=await Promise.race([env.MCP_VM2_LAUNCH_AUTHORITY.readNativeSignerRotation(request,env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN),
        new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,end-Date.now()));})]);
      const evidence=await nativeSignerRotationEvidence(result,request);
      if(!evidence||Date.now()>=end||env.MCP_VM2_LAUNCH_SIGNER_POLICY!==policy.raw||
        env.MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED!=="true"||(previous!==undefined&&previous!==evidence))return false;
      previous=evidence;return true;
    }finally{clearTimeout(timer);}
  };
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

async function signScopedOff(request:Request,env:SignerEnv,acquire:boolean):Promise<Response>{
  let privateBytes:Uint8Array<ArrayBuffer>|undefined;
  try{
    const end=Date.now()+5_000;
    const enabled=()=>acquire?env.MCP_VM2_OFF_ACQUIRE_SIGNING_ENABLED==="true":env.MCP_VM2_OFF_INSTALL_SIGNING_ENABLED==="true";
    if(!enabled())return vm2PrivateReply();
    const body=acquire?null:await readVm2OffInstallPrivateRequest(request,offInstallSignerUrl,env.MCP_VM2_LAUNCH_SIGNER_TOKEN);
    const acquisition=acquire?await readVm2OffAcquirePrivateRequest(request,offAcquireSignerUrl,env.MCP_VM2_LAUNCH_SIGNER_TOKEN):null;
    const prior=body?.intent??acquisition?.plan;
    if(!prior)return vm2PrivateReply();
    const policy=policyFor(env,{intent:prior.priorIntent,intentSha256:prior.priorIntentSha256});
    const token=env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,authority=env.MCP_VM2_LAUNCH_AUTHORITY,keyHex=env.MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX;
    const current=()=>!request.signal.aborted&&Date.now()<end&&enabled()&&(body?currentVm2OffInstallRequest(body):!!acquisition&&currentVm2OffAcquireRequest(acquisition));
    const observePlacement=policy?rotationObserver(env,policy,end):async()=>false;
    const observeOff=async()=>{
      if(!await observePlacement())return false;
      if(!authority||!token||!current())return false;
      const receipt=body?authority.readReservedOffInstall?.(body,token):acquisition?authority.readReservedOffAcquire?.(acquisition,token):undefined;
      if(!receipt)return false;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const value=await Promise.race([receipt,new Promise<null>(resolve=>{
          timer=setTimeout(()=>resolve(null),Math.max(0,end-Date.now()));})]);
        return current()&&(body?exactVm2OffInstallEvidence(value,body):!!acquisition&&exactVm2OffAcquireEvidence(value,acquisition));
      }finally{clearTimeout(timer);}
    };
    if(!policy||!token||!matchesVm2LaunchPrivateToken(token,token)||token===env.MCP_VM2_LAUNCH_SIGNER_TOKEN||
      !authority||(body?!authority.readReservedOffInstall:!authority.readReservedOffAcquire)||typeof keyHex!=="string"||!PKCS8.test(keyHex)||!current()||!await observeOff())return vm2PrivateReply();
    if(hex(await crypto.subtle.digest("SHA-256",policy.spki))!==policy.fingerprint)return vm2PrivateReply();
    privateBytes=unhex(keyHex);const key=await crypto.subtle.importKey("pkcs8",privateBytes,"Ed25519",false,["sign"]);privateBytes.fill(0);
    const publicKey=await crypto.subtle.importKey("spki",policy.spki,"Ed25519",false,["verify"]);
    const canonical=body?canonicalVm2OffInstallIntent(body.intent):acquisition?canonicalVm2OffAcquirePlan(acquisition.plan):null;
    if(!canonical||!current())return vm2PrivateReply();
    const message=encoder.encode(canonical),signature=await crypto.subtle.sign("Ed25519",key,message);
    if(signature.byteLength!==64||!await crypto.subtle.verify("Ed25519",publicKey,signature,message)||!current()||!await observeOff()||!current())return vm2PrivateReply();
    return vm2PrivateReply({signature:hex(signature)},200);
  }catch{return vm2PrivateReply();}finally{privateBytes?.fill(0);}
}

async function signPrepare(request:Request,env:SignerEnv):Promise<Response>{
  let privateBytes:Uint8Array<ArrayBuffer>|undefined;
  try{
    const end=Date.now()+5_000;
    const enabled=()=>env.MCP_VM2_OFF_PREPARE_SIGNING_ENABLED==="true";
    if(!enabled())return vm2PrivateReply();
    const body=await readVm2OffPreparePrivateRequest(request,offPrepareSignerUrl,env.MCP_VM2_LAUNCH_SIGNER_TOKEN);
    const prior=body?.intent;
    if(!prior)return vm2PrivateReply();
    const policy=policyFor(env,{intent:prior.priorIntent,intentSha256:prior.priorIntentSha256});
    const token=env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,authority=env.MCP_VM2_LAUNCH_AUTHORITY,keyHex=env.MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX;
    const current=()=>!request.signal.aborted&&Date.now()<end&&enabled()&&!!body&&currentVm2OffPrepareRequest(body);
    const observePlacement=policy?rotationObserver(env,policy,end):async()=>false;
    const observeOff=async()=>{
      if(!await observePlacement())return false;
      if(!authority||!token||!current())return false;
      const receipt=body?authority.readReservedOffPrepare?.(body,token):undefined;
      if(!receipt)return false;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const value=await Promise.race([receipt,new Promise<null>(resolve=>{
          timer=setTimeout(()=>resolve(null),Math.max(0,end-Date.now()));})]);
        return current()&&!!body&&exactVm2OffPrepareEvidence(value,body);
      }finally{clearTimeout(timer);}
    };
    if(!policy||!token||!matchesVm2LaunchPrivateToken(token,token)||token===env.MCP_VM2_LAUNCH_SIGNER_TOKEN||
      !authority||!authority.readReservedOffPrepare||typeof keyHex!=="string"||!PKCS8.test(keyHex)||!current()||!await observeOff())return vm2PrivateReply();
    if(hex(await crypto.subtle.digest("SHA-256",policy.spki))!==policy.fingerprint)return vm2PrivateReply();
    privateBytes=unhex(keyHex);const key=await crypto.subtle.importKey("pkcs8",privateBytes,"Ed25519",false,["sign"]);privateBytes.fill(0);
    const publicKey=await crypto.subtle.importKey("spki",policy.spki,"Ed25519",false,["verify"]);
    const canonical=body?canonicalVm2OffPrepareIntent(body.intent):null;
    if(!canonical||!current())return vm2PrivateReply();
    const message=encoder.encode(canonical),signature=await crypto.subtle.sign("Ed25519",key,message);
    if(signature.byteLength!==64||!await crypto.subtle.verify("Ed25519",publicKey,signature,message)||!current()||!await observeOff()||!current())return vm2PrivateReply();
    return vm2PrivateReply({signature:hex(signature)},200);
  }catch{return vm2PrivateReply();}finally{privateBytes?.fill(0);}
}

// V3 has an independent private protocol and explicit opt-in. The authority must
// establish the authenticated failed-before-peer terminal, fresh owner grant,
// compatible host and unique live reservation before serving the receipt.
async function signRecovery(request:Request,env:SignerEnv):Promise<Response>{
  let privateBytes:Uint8Array<ArrayBuffer>|undefined;
  try{
    const end=Date.now()+5_000;
    if(env.MCP_VM2_NATIVE_RECOVERY_SIGNING_ENABLED!=="true")return vm2PrivateReply();
    const signerToken=env.MCP_VM2_LAUNCH_SIGNER_TOKEN,token=env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
      authority=env.MCP_VM2_LAUNCH_AUTHORITY,keyHex=env.MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX;
    const b=await readVm2RecoveryPrivateRequest(request,recoverySignerUrl,signerToken);
    if(!b)return vm2PrivateReply();
    const policy=policyFor(env,b);
    if(!policy||policy.rotation||typeof token!=="string"||!matchesVm2LaunchPrivateToken(token,token)||
      token===signerToken||!authority||typeof authority.readReservedRecoveryLaunch!=="function"||
      typeof authority.readRecoverySignerPlacement!=="function"||typeof keyHex!=="string"||!PKCS8.test(keyHex))return vm2PrivateReply();
    const placement=await readVm2RecoverySignerPlacementRequest({genesisBinding:policy.genesisBinding,request:b,
      policyNotBeforeAtMs:policy.notBeforeAtMs,issuerSpkiSha256:policy.fingerprint});
    if(!placement)return vm2PrivateReply();
    const current=()=>!request.signal.aborted&&Date.now()<end&&currentVm2RecoveryRequest(b)&&
      env.MCP_VM2_NATIVE_RECOVERY_SIGNING_ENABLED==="true"&&env.MCP_VM2_LAUNCH_SIGNER_POLICY===policy.raw&&
      env.MCP_VM2_LAUNCH_SIGNER_TOKEN===signerToken&&env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN===token&&
      env.MCP_VM2_LAUNCH_AUTHORITY===authority&&env.MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX===keyHex;
    let previousPlacement:string|undefined;
    const observePlacement=async()=>{
      if(!current())return false;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const value=await Promise.race([authority.readRecoverySignerPlacement!(placement,token),new Promise<null>(resolve=>{
          timer=setTimeout(()=>resolve(null),Math.max(0,end-Date.now()));})]);
        const proof=await vm2RecoverySignerPlacementEvidence(value,placement),commitment=proof&&JSON.stringify(proof);
        if(!commitment||!current()||(previousPlacement!==undefined&&previousPlacement!==commitment))return false;
        previousPlacement=commitment;return true;
      }finally{clearTimeout(timer);}
    };
    const observeRecovery=async()=>{
      if(!current())return false;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const x=await Promise.race([authority.readReservedRecoveryLaunch!(b,token),new Promise<null>(resolve=>{
          timer=setTimeout(()=>resolve(null),Math.max(0,end-Date.now()));})]);
        return current()&&exactVm2RecoveryEvidence(x,b);
      }finally{clearTimeout(timer);}
    };
    if(!await observeRecovery()||!await observePlacement()||hex(await crypto.subtle.digest("SHA-256",policy.spki))!==policy.fingerprint||!current())return vm2PrivateReply();
    privateBytes=unhex(keyHex);
    const key=await crypto.subtle.importKey("pkcs8",privateBytes,"Ed25519",false,["sign"]);privateBytes.fill(0);
    const publicKey=await crypto.subtle.importKey("spki",policy.spki,"Ed25519",false,["verify"]);
    const canonical=canonicalVm2RecoveryLaunchIntent(b.intent);
    if(!canonical||!current())return vm2PrivateReply();
    const message=encoder.encode(canonical),signature=await crypto.subtle.sign("Ed25519",key,message);
    if(signature.byteLength!==64||!await crypto.subtle.verify("Ed25519",publicKey,signature,message)||
      !current()||!await observeRecovery()||!await observePlacement()||!current())return vm2PrivateReply();
    return vm2PrivateReply({signature:hex(signature)},200);
  }catch{return vm2PrivateReply();}
  finally{privateBytes?.fill(0);}
}

export default {
  async fetch(request: Request, env: SignerEnv): Promise<Response> {
    if(request.url===recoverySignerUrl)return signRecovery(request,env);
    if(request.url===offPrepareSignerUrl)return signPrepare(request,env);
    if(request.url===offInstallSignerUrl)return signScopedOff(request,env,false);
    if(request.url===offAcquireSignerUrl)return signScopedOff(request,env,true);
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
      const observePlacement=policy?rotationObserver(env,policy,end):async()=>false;
      if (!policy || typeof token !== "string" || !matchesVm2LaunchPrivateToken(token,token) ||
          token === env.MCP_VM2_LAUNCH_SIGNER_TOKEN || !authority || typeof authority.readReservedLaunch !== "function" ||
          typeof keyHex !== "string" || !PKCS8.test(keyHex) || !current() ||
          !await observe(authority,body,token,end) || !await observePlacement() || !current()) return vm2PrivateReply();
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
          !current() || !await observe(authority,body,token,end) || !await observePlacement() || !current()) return vm2PrivateReply();
      return vm2PrivateReply({signature:hex(signature)},200);
    } catch { return vm2PrivateReply(); }
    finally { privateBytes?.fill(0); }
  },
};
