import {
  readVm2AnyLaunchIntent, vm2LaunchIntentSha256, type Vm2AnyLaunchIntent,
  readVm2OffInstallIntent, vm2OffInstallIntentSha256, type Vm2OffInstallIntent,
  readVm2OffAcquirePlan,vm2OffAcquirePlanSha256,type Vm2OffAcquirePlan,
  readVm2OffPrepareIntent,vm2OffPrepareIntentSha256,type Vm2OffPrepareIntent,
  readVm2LaunchBootBinding,type Vm2LaunchBootIntent,
  readVm2RecoveryLaunchIntent,vm2RecoveryLaunchIntentSha256,type Vm2RecoveryLaunchIntent,type Vm2LaunchBootBinding,
} from "@vs-code-gpt/shared/browser-only-launch-contract";

export const authorityUrl = "https://vm2-launch-authority.internal/v1/reserved";
export const signerUrl = "https://vm2-launch-signing.internal/v1/sign";
const HEX64 = /^[a-f0-9]{64}$/u;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const MAX_BYTES = 4096;
export type Vm2LaunchSignRequest = Readonly<{intent: Vm2AnyLaunchIntent; intentSha256: string}>;
export type Vm2LaunchReservedEvidence = Readonly<{
  state: "reserved"; intentSha256: string; policyRevision: number; expiresAtMs: number
}>;

export function exactVm2Keys(x: unknown, keys: readonly string[]): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x) &&
    Object.keys(x).sort().join(",") === [...keys].sort().join(",");
}

export function matchesVm2LaunchPrivateToken(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== "string" || typeof expected !== "string" || !TOKEN.test(actual) || !TOKEN.test(expected)) return false;
  let different = 0;
  for (let i = 0; i < 43; i++) different |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return different === 0;
}

export function isVm2LaunchAuthorityRequest(request: Request): boolean {
  return request.url === authorityUrl && request.method === "POST";
}

export function vm2PrivateReply(value: unknown = null, status = 404): Response {
  return Response.json(value, {status, headers: {"cache-control": "no-store", "x-content-type-options": "nosniff"}});
}

export function makeVm2LaunchRequest(
  url: typeof signerUrl | typeof authorityUrl, token: string, body: Vm2LaunchSignRequest, signal: AbortSignal,
): Request {
  // Refuse all non-200 replies in the caller without following redirects, including on older Workers.
  return new Request(url, {method: "POST", redirect: "manual", signal, headers: {
    "content-type": "application/json", authorization: "Bearer " + token,
  }, body: JSON.stringify(body)});
}

export async function readVm2LaunchSignRequest(value: unknown): Promise<Vm2LaunchSignRequest | null> {
  if (!exactVm2Keys(value, ["intent","intentSha256"]) ||
      typeof value.intentSha256 !== "string" || !HEX64.test(value.intentSha256)) return null;
  const intent = readVm2AnyLaunchIntent(value.intent);
  if (!intent || await vm2LaunchIntentSha256(intent) !== value.intentSha256) return null;
  return {intent, intentSha256: value.intentSha256};
}

export function currentVm2LaunchRequest(body: Vm2LaunchSignRequest, now = Date.now()): boolean {
  return Number.isSafeInteger(now) && now >= body.intent.issuedAtMs && now < body.intent.expiresAtMs;
}

async function readVm2PrivateJson(request: Request, url: string, expected: unknown):Promise<{raw:string;value:unknown}|null> {
  const header = request.headers.get("authorization");
  if (request.method !== "POST" || request.url !== url || request.signal.aborted ||
      request.headers.get("content-type") !== "application/json" || request.headers.has("content-encoding") ||
      !header?.startsWith("Bearer ") || !matchesVm2LaunchPrivateToken(header.slice(7), expected)) return null;
  const length = request.headers.get("content-length");
  if (length !== null && (!/^[1-9][0-9]{0,3}$/u.test(length) || Number(length) > MAX_BYTES)) return null;
  const stream = request.body?.getReader();
  if (!stream) return null;
  const deadline = Date.now() + 3_000;
  try {
    const bytes = new Uint8Array(MAX_BYTES);
    let size = 0;
    for (;;) {
      if (Date.now() >= deadline || request.signal.aborted) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([stream.read(), new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      })]).finally(() => clearTimeout(timer));
      if (!chunk || Date.now() >= deadline || request.signal.aborted) return null;
      const {value, done} = chunk;
      if (done) break;
      if (size + value.length > MAX_BYTES) return null;
      bytes.set(value, size);
      size += value.length;
    }
    if (length !== null && size !== Number(length)) return null;
    const raw = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0,size));
    return {raw,value:JSON.parse(raw)};
  } catch { return null; }
  finally { void stream.cancel().catch(() => {}); }
}

export async function readVm2PrivateRequest(request:Request,url:typeof signerUrl|typeof authorityUrl,expected:unknown):Promise<Vm2LaunchSignRequest|null>{
  const json=await readVm2PrivateJson(request,url,expected);
  if(!json)return null;
  const body=await readVm2LaunchSignRequest(json.value);
  return body&&json.raw===JSON.stringify(body)&&currentVm2LaunchRequest(body)?body:null;
}

export function evidenceForVm2Launch(body: Vm2LaunchSignRequest): Vm2LaunchReservedEvidence {
  return {state:"reserved", intentSha256:body.intentSha256, policyRevision:body.intent.policyRevision,
    expiresAtMs:body.intent.expiresAtMs};
}

export function exactVm2LaunchEvidence(value: unknown, body: Vm2LaunchSignRequest): value is Vm2LaunchReservedEvidence {
  return exactVm2Keys(value, ["state","intentSha256","policyRevision","expiresAtMs"]) &&
    value.state === "reserved" && value.intentSha256 === body.intentSha256 &&
    value.policyRevision === body.intent.policyRevision && value.expiresAtMs === body.intent.expiresAtMs;
}

export async function handleVm2LaunchAuthorityRequest(
  request: Request, authorityToken: unknown, authorize: (intent: Vm2AnyLaunchIntent, digest: string) => Promise<boolean>,
): Promise<Response> {
  try {
    const body = await readVm2PrivateRequest(request, authorityUrl, authorityToken);
    if (body && !request.signal.aborted && currentVm2LaunchRequest(body) &&
        await authorize(body.intent, body.intentSha256) === true &&
        !request.signal.aborted && currentVm2LaunchRequest(body)) return vm2PrivateReply(evidenceForVm2Launch(body), 200);
  } catch { /* Fail closed without exposing capabilities or provider errors. */ }
  return vm2PrivateReply();
}

export const offInstallSignerUrl="https://vm2-launch-signing.internal/v1/install-off-sign";
export const offInstallAuthorityUrl="https://vm2-launch-authority.internal/v1/install-off-reserved";
export type Vm2OffInstallSignRequest=Readonly<{intent:Vm2OffInstallIntent;intentSha256:string}>;
export type Vm2OffInstallReservedEvidence=Readonly<{state:"reserved-off-install";intentSha256:string;candidateKey:string;grantSha256:string;policyRevision:number;expiresAtMs:number}>;
export function isVm2OffInstallAuthorityRequest(request:Pick<Request,"url"|"method">):boolean{
  return request.url===offInstallAuthorityUrl&&request.method==="POST";
}
export function makeVm2OffInstallRequest(url:typeof offInstallAuthorityUrl|typeof offInstallSignerUrl,token:string,body:Vm2OffInstallSignRequest,signal:AbortSignal):Request {
  return new Request(url,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body)});
}
export async function readVm2OffInstallSignRequest(value:unknown):Promise<Vm2OffInstallSignRequest|null>{
  if(!exactVm2Keys(value,["intent","intentSha256"])||typeof value.intentSha256!=="string"||!HEX64.test(value.intentSha256))return null;
  const intent=readVm2OffInstallIntent(value.intent);
  return intent&&await vm2OffInstallIntentSha256(intent)===value.intentSha256?{intent,intentSha256:value.intentSha256}:null;
}
export function currentVm2OffInstallRequest(body:Vm2OffInstallSignRequest,now=Date.now()):boolean{
  return Number.isSafeInteger(now)&&now>=body.intent.issuedAtMs&&now<body.intent.expiresAtMs;
}
export async function readVm2OffInstallPrivateRequest(request:Request,url:typeof offInstallSignerUrl|typeof offInstallAuthorityUrl,expected:unknown):Promise<Vm2OffInstallSignRequest|null>{
  const json=await readVm2PrivateJson(request,url,expected);
  if(!json)return null;
  const body=await readVm2OffInstallSignRequest(json.value);
  return body&&json.raw===JSON.stringify(body)&&currentVm2OffInstallRequest(body)?body:null;
}
export function evidenceForVm2OffInstall(body:Vm2OffInstallSignRequest):Vm2OffInstallReservedEvidence{
  return {state:"reserved-off-install",intentSha256:body.intentSha256,candidateKey:body.intent.candidateKey,
    grantSha256:body.intent.grantSha256,policyRevision:body.intent.policyRevision,expiresAtMs:body.intent.expiresAtMs};
}
export function exactVm2OffInstallEvidence(value:unknown,body:Vm2OffInstallSignRequest):value is Vm2OffInstallReservedEvidence{
  const expected=evidenceForVm2OffInstall(body);
  return exactVm2Keys(value,Object.keys(expected))&&Object.entries(expected).every(([k,v])=>value[k]===v);
}
export async function handleVm2OffInstallAuthorityRequest(request:Request,authorityToken:unknown,
  authorize:(intent:Vm2OffInstallIntent,digest:string)=>Promise<boolean>):Promise<Response>{
  try{
    const body=await readVm2OffInstallPrivateRequest(request,offInstallAuthorityUrl,authorityToken);
    if(body&&!request.signal.aborted&&currentVm2OffInstallRequest(body)&&await authorize(body.intent,body.intentSha256)===true&&
      !request.signal.aborted&&currentVm2OffInstallRequest(body))return vm2PrivateReply(evidenceForVm2OffInstall(body),200);
  }catch{/* no capability leakage */}
  return vm2PrivateReply();
}

/** Small, bounded private reply decoder; a service binding is not permission
 * to trust an arbitrary response, path, redirect or token. */
async function offInstallPrivateReply(response:Response,signal:AbortSignal,maxBytes=512):Promise<unknown>{
  if(response.status!==200||signal.aborted||!response.body){
    void response.body?.cancel().catch(()=>undefined);return null;
  }
  const reader=response.body.getReader(),bytes=new Uint8Array(maxBytes),deadline=Date.now()+3000;
  let n=0;
  try{
    for(;;){
      if(signal.aborted||Date.now()>=deadline)return null;
      let timer:ReturnType<typeof setTimeout>|undefined;
      const x=await Promise.race([reader.read(),new Promise<null>(resolve=>{
        timer=setTimeout(()=>resolve(null),Math.max(0,deadline-Date.now()));})]).finally(()=>clearTimeout(timer));
      if(!x||signal.aborted||Date.now()>=deadline)return null;
      if(x.done)break;
      if(x.value.byteLength>bytes.length-n)return null;
      bytes.set(x.value,n);n+=x.value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,n)));
  }catch{return null;}finally{bytes.fill(0);void reader.cancel().catch(()=>undefined);}
}
export async function readReservedVm2OffInstallThroughStub(stub:Readonly<{fetch(request:Request):Promise<Response>}>,
  token:string,payload:unknown,signal:AbortSignal):Promise<Vm2OffInstallReservedEvidence|null>{
  if(!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const body=await readVm2OffInstallSignRequest(payload);
    if(!body||!currentVm2OffInstallRequest(body)||signal.aborted)return null;
    const reply=await stub.fetch(makeVm2OffInstallRequest(offInstallAuthorityUrl,token,body,signal));
    const value=await offInstallPrivateReply(reply,signal);
    return !signal.aborted&&currentVm2OffInstallRequest(body)&&exactVm2OffInstallEvidence(value,body)?value:null;
  }catch{return null;}
}
export async function signVm2OffInstallThroughBinding(binding:Readonly<{fetch(input:string,init:RequestInit):Promise<Response>}>|undefined,
  token:string|undefined,prepared:Vm2OffInstallSignRequest,signal:AbortSignal):Promise<string|null>{
  if(!binding||typeof token!=="string"||!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const body=await readVm2OffInstallSignRequest(prepared);
    if(!body||!currentVm2OffInstallRequest(body)||signal.aborted)return null;
    const reply=await binding.fetch(offInstallSignerUrl,{method:"POST",redirect:"error",signal,headers:{
      "content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body)});
    const value=await offInstallPrivateReply(reply,signal);
    return !signal.aborted&&currentVm2OffInstallRequest(body)&&exactVm2Keys(value,["signature"])&&
      typeof value.signature==="string"&&/^[a-f0-9]{128}$/u.test(value.signature)?value.signature:null;
  }catch{return null;}
}

export const offAcquireSignerUrl="https://vm2-launch-signing.internal/v1/acquire-artifact-sign";
export const offAcquireAuthorityUrl="https://vm2-launch-authority.internal/v1/acquire-artifact-reserved";
export type Vm2OffAcquireSignRequest=Readonly<{plan:Vm2OffAcquirePlan;planSha256:string}>;
export type Vm2OffAcquireReservedEvidence=Readonly<{state:"reserved-off-acquire";planSha256:string;artifactId:string;zipSha256:string;urlSha256:string;expiresAtMs:number}>;
export function isVm2OffAcquireAuthorityRequest(r:Pick<Request,"url"|"method">):boolean{return r.url===offAcquireAuthorityUrl&&r.method==="POST";}
export async function readVm2OffAcquireSignRequest(value:unknown):Promise<Vm2OffAcquireSignRequest|null>{
  if(!exactVm2Keys(value,["plan","planSha256"])||typeof value.planSha256!=="string"||!HEX64.test(value.planSha256))return null;
  const plan=readVm2OffAcquirePlan(value.plan);
  return plan&&await vm2OffAcquirePlanSha256(plan)===value.planSha256?{plan,planSha256:value.planSha256}:null;
}
export function currentVm2OffAcquireRequest(b:Vm2OffAcquireSignRequest,now=Date.now()):boolean{return Number.isSafeInteger(now)&&now>=b.plan.issuedAtMs&&now<b.plan.expiresAtMs;}
function makeAcquireRequest(url:typeof offAcquireAuthorityUrl|typeof offAcquireSignerUrl,token:string,b:Vm2OffAcquireSignRequest,signal:AbortSignal):Request{
  return new Request(url,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(b)});
}
export async function readVm2OffAcquirePrivateRequest(r:Request,url:typeof offAcquireAuthorityUrl|typeof offAcquireSignerUrl,token:unknown):Promise<Vm2OffAcquireSignRequest|null>{
  const json=await readVm2PrivateJson(r,url,token);
  if(!json)return null;
  const b=await readVm2OffAcquireSignRequest(json.value);
  return b&&json.raw===JSON.stringify(b)&&currentVm2OffAcquireRequest(b)?b:null;
}
export function evidenceForVm2OffAcquire(b:Vm2OffAcquireSignRequest):Vm2OffAcquireReservedEvidence{
  return {state:"reserved-off-acquire",planSha256:b.planSha256,artifactId:b.plan.artifact.artifactId,zipSha256:b.plan.zipSha256,urlSha256:b.plan.urlSha256,expiresAtMs:b.plan.expiresAtMs};
}
export function exactVm2OffAcquireEvidence(x:unknown,b:Vm2OffAcquireSignRequest):x is Vm2OffAcquireReservedEvidence{
  const e=evidenceForVm2OffAcquire(b);return exactVm2Keys(x,Object.keys(e))&&Object.entries(e).every(([k,v])=>x[k]===v);
}
export async function handleVm2OffAcquireAuthorityRequest(r:Request,token:unknown,authorize:(p:Vm2OffAcquirePlan,digest:string)=>Promise<boolean>):Promise<Response>{
  try{
    const b=await readVm2OffAcquirePrivateRequest(r,offAcquireAuthorityUrl,token);
    if(b&&!r.signal.aborted&&currentVm2OffAcquireRequest(b)&&await authorize(b.plan,b.planSha256)===true&&
      !r.signal.aborted&&currentVm2OffAcquireRequest(b))return vm2PrivateReply(evidenceForVm2OffAcquire(b),200);
  }catch{}
  return vm2PrivateReply();
}
export async function readReservedVm2OffAcquireThroughStub(stub:Readonly<{fetch(request:Request):Promise<Response>}>,token:string,payload:unknown,signal:AbortSignal):Promise<Vm2OffAcquireReservedEvidence|null>{
  if(!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const b=await readVm2OffAcquireSignRequest(payload);if(!b||!currentVm2OffAcquireRequest(b)||signal.aborted)return null;
    const x=await offInstallPrivateReply(await stub.fetch(makeAcquireRequest(offAcquireAuthorityUrl,token,b,signal)),signal);
    return !signal.aborted&&currentVm2OffAcquireRequest(b)&&exactVm2OffAcquireEvidence(x,b)?x:null;
  }catch{return null;}
}
export async function signVm2OffAcquireThroughBinding(binding:Readonly<{fetch(input:string,init:RequestInit):Promise<Response>}>|undefined,token:string|undefined,prepared:Vm2OffAcquireSignRequest,signal:AbortSignal):Promise<string|null>{
  if(!binding||typeof token!=="string"||!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const b=await readVm2OffAcquireSignRequest(prepared);if(!b||!currentVm2OffAcquireRequest(b)||signal.aborted)return null;
    const reply=await binding.fetch(offAcquireSignerUrl,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(b)});
    const x=await offInstallPrivateReply(reply,signal);
    return !signal.aborted&&currentVm2OffAcquireRequest(b)&&exactVm2Keys(x,["signature"])&&typeof x.signature==="string"&&/^[a-f0-9]{128}$/u.test(x.signature)?x.signature:null;
  }catch{return null;}
}

export const offPrepareSignerUrl="https://vm2-launch-signing.internal/v1/prepare-off-grant-sign";
export const offPrepareAuthorityUrl="https://vm2-launch-authority.internal/v1/prepare-off-grant-reserved";
export type Vm2OffPrepareSignRequest=Readonly<{intent:Vm2OffPrepareIntent;intentSha256:string}>;
export type Vm2OffPrepareReservedEvidence=Readonly<{state:"reserved-off-prepare";intentSha256:string;artifactId:string;acquisitionPlanSha256:string;catalogContractRevision:string;expiresAtMs:number}>;
export function isVm2OffPrepareAuthorityRequest(r:Pick<Request,"url"|"method">):boolean{return r.url===offPrepareAuthorityUrl&&r.method==="POST";}
export async function readVm2OffPrepareSignRequest(value:unknown):Promise<Vm2OffPrepareSignRequest|null>{
  if(!exactVm2Keys(value,["intent","intentSha256"])||typeof value.intentSha256!=="string"||!HEX64.test(value.intentSha256))return null;
  const intent=readVm2OffPrepareIntent(value.intent);
  return intent&&await vm2OffPrepareIntentSha256(intent)===value.intentSha256?{intent,intentSha256:value.intentSha256}:null;
}
export function currentVm2OffPrepareRequest(b:Vm2OffPrepareSignRequest,now=Date.now()):boolean{return Number.isSafeInteger(now)&&now>=b.intent.issuedAtMs&&now<b.intent.expiresAtMs;}
function makePrepareRequest(url:typeof offPrepareAuthorityUrl|typeof offPrepareSignerUrl,token:string,b:Vm2OffPrepareSignRequest,signal:AbortSignal):Request{
  return new Request(url,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(b)});
}
export async function readVm2OffPreparePrivateRequest(r:Request,url:typeof offPrepareAuthorityUrl|typeof offPrepareSignerUrl,token:unknown):Promise<Vm2OffPrepareSignRequest|null>{
  const json=await readVm2PrivateJson(r,url,token);
  if(!json)return null;
  const b=await readVm2OffPrepareSignRequest(json.value);
  return b&&json.raw===JSON.stringify(b)&&currentVm2OffPrepareRequest(b)?b:null;
}
export function evidenceForVm2OffPrepare(b:Vm2OffPrepareSignRequest):Vm2OffPrepareReservedEvidence{
  return {state:"reserved-off-prepare",intentSha256:b.intentSha256,artifactId:b.intent.artifact.artifactId,acquisitionPlanSha256:b.intent.acquisitionPlanSha256,catalogContractRevision:b.intent.catalogContractRevision,expiresAtMs:b.intent.expiresAtMs};
}
export function exactVm2OffPrepareEvidence(x:unknown,b:Vm2OffPrepareSignRequest):x is Vm2OffPrepareReservedEvidence{
  const e=evidenceForVm2OffPrepare(b);return exactVm2Keys(x,Object.keys(e))&&Object.entries(e).every(([k,v])=>x[k]===v);
}
export async function handleVm2OffPrepareAuthorityRequest(r:Request,token:unknown,authorize:(p:Vm2OffPrepareIntent,digest:string)=>Promise<boolean>):Promise<Response>{
  try{
    const b=await readVm2OffPreparePrivateRequest(r,offPrepareAuthorityUrl,token);
    if(b&&!r.signal.aborted&&currentVm2OffPrepareRequest(b)&&await authorize(b.intent,b.intentSha256)===true&&
      !r.signal.aborted&&currentVm2OffPrepareRequest(b))return vm2PrivateReply(evidenceForVm2OffPrepare(b),200);
  }catch{}
  return vm2PrivateReply();
}
export async function readReservedVm2OffPrepareThroughStub(stub:Readonly<{fetch(request:Request):Promise<Response>}>,token:string,payload:unknown,signal:AbortSignal):Promise<Vm2OffPrepareReservedEvidence|null>{
  if(!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const b=await readVm2OffPrepareSignRequest(payload);if(!b||!currentVm2OffPrepareRequest(b)||signal.aborted)return null;
    const x=await offInstallPrivateReply(await stub.fetch(makePrepareRequest(offPrepareAuthorityUrl,token,b,signal)),signal);
    return !signal.aborted&&currentVm2OffPrepareRequest(b)&&exactVm2OffPrepareEvidence(x,b)?x:null;
  }catch{return null;}
}
export async function signVm2OffPrepareThroughBinding(binding:Readonly<{fetch(input:string,init:RequestInit):Promise<Response>}>|undefined,token:string|undefined,prepared:Vm2OffPrepareSignRequest,signal:AbortSignal):Promise<string|null>{
  if(!binding||typeof token!=="string"||!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const b=await readVm2OffPrepareSignRequest(prepared);if(!b||!currentVm2OffPrepareRequest(b)||signal.aborted)return null;
    const reply=await binding.fetch(offPrepareSignerUrl,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(b)});
    const x=await offInstallPrivateReply(reply,signal);
    return !signal.aborted&&currentVm2OffPrepareRequest(b)&&exactVm2Keys(x,["signature"])&&typeof x.signature==="string"&&/^[a-f0-9]{128}$/u.test(x.signature)?x.signature:null;
  }catch{return null;}
}

export const nativeSignerRotationUrl="https://vm2-launch-authority.internal/v1/native-signer-rotation";
type NativeSignerBinding=Vm2LaunchBootIntent["binding"];
export type NativeSignerRotationRequest=Readonly<{genesisBinding:NativeSignerBinding;targetBinding:NativeSignerBinding;policyRevision:number;notBeforeAtMs:number}>;
export function readNativeSignerRotationRequest(raw:unknown):NativeSignerRotationRequest|null{
  if(!exactVm2Keys(raw,["genesisBinding","targetBinding","policyRevision","notBeforeAtMs"])||
    typeof raw.policyRevision!=="number"||!Number.isSafeInteger(raw.policyRevision)||raw.policyRevision<=0||
    typeof raw.notBeforeAtMs!=="number"||!Number.isSafeInteger(raw.notBeforeAtMs)||raw.notBeforeAtMs<=0)return null;
  const genesisBinding=readVm2LaunchBootBinding(raw.genesisBinding),targetBinding=readVm2LaunchBootBinding(raw.targetBinding);
  if(!genesisBinding||!targetBinding||genesisBinding.sourceCommit===targetBinding.sourceCommit||
    genesisBinding.archiveSha256===targetBinding.archiveSha256)return null;
  const stable=(b:NativeSignerBinding)=>Object.fromEntries(Object.entries(b).filter(([k])=>!["sourceCommit","archiveSha256","unitSha256"].includes(k)));
  return JSON.stringify(stable(genesisBinding))===JSON.stringify(stable(targetBinding))?
    {genesisBinding,targetBinding,policyRevision:raw.policyRevision,notBeforeAtMs:raw.notBeforeAtMs}:null;
}
export function isNativeSignerRotationRequest(r:Pick<Request,"method"|"url">):boolean{
  return r.method==="POST"&&r.url===nativeSignerRotationUrl;
}
async function nativeSignerRequestSha(r:NativeSignerRotationRequest):Promise<string>{
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(r)))),
    v=>v.toString(16).padStart(2,"0")).join("");
}
export async function nativeSignerRotationEvidence(x:unknown,r:NativeSignerRotationRequest):Promise<string|null>{
  return exactVm2Keys(x,["state","requestSha256","placementSha256"])&&x.state==="rotated"&&
    x.requestSha256===await nativeSignerRequestSha(r)&&typeof x.placementSha256==="string"&&HEX64.test(x.placementSha256)?x.placementSha256:null;
}
export async function handleNativeSignerRotationRequest(r:Request,token:unknown,read:(q:NativeSignerRotationRequest)=>Promise<string|null>):Promise<Response>{
  try{
    const json=await readVm2PrivateJson(r,nativeSignerRotationUrl,token),q=json&&readNativeSignerRotationRequest(json.value);
    if(!json||!q||json.raw!==JSON.stringify(q)||r.signal.aborted)return vm2PrivateReply();
    const placementSha256=await read(q);
    if(!placementSha256||!HEX64.test(placementSha256)||r.signal.aborted)return vm2PrivateReply();
    return vm2PrivateReply({state:"rotated",requestSha256:await nativeSignerRequestSha(q),placementSha256},200);
  }catch{return vm2PrivateReply();}
}
export async function readNativeSignerRotationThroughStub(stub:Readonly<{fetch(r:Request):Promise<Response>}>,token:string,payload:unknown,signal:AbortSignal):Promise<unknown>{
  try{
    const q=readNativeSignerRotationRequest(payload);if(!q||!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
    const reply=await stub.fetch(new Request(nativeSignerRotationUrl,{method:"POST",redirect:"error",signal,
      headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(q)}));
    const value=await offInstallPrivateReply(reply,signal);
    return !signal.aborted&&await nativeSignerRotationEvidence(value,q)?value:null;
  }catch{return null;}
}

export const recoverySignerUrl="https://vm2-launch-signing.internal/v3/recovery-sign";
export const recoveryAuthorityUrl="https://vm2-launch-authority.internal/v3/recovery-reserved";
export type Vm2RecoveryLaunchSignRequest=Readonly<{intent:Vm2RecoveryLaunchIntent;intentSha256:string}>;
export type Vm2RecoveryLaunchReservedEvidence=Readonly<{
  state:"reserved-recovery-launch";intentSha256:string;policyRevision:number;expiresAtMs:number;priorGeneration:number;
  predecessorOperationId:string;predecessorIntentSha256:string;hostQuiescentSha256:string;terminalSha256:string;
}>;
export function isVm2RecoveryLaunchAuthorityRequest(r:Pick<Request,"url"|"method">):boolean{
  return r.url===recoveryAuthorityUrl&&r.method==="POST";
}
export async function readVm2RecoveryLaunchSignRequest(value:unknown):Promise<Vm2RecoveryLaunchSignRequest|null>{
  if(!exactVm2Keys(value,["intent","intentSha256"])||typeof value.intentSha256!=="string"||!HEX64.test(value.intentSha256))return null;
  const intent=readVm2RecoveryLaunchIntent(value.intent);
  return intent&&await vm2RecoveryLaunchIntentSha256(intent)===value.intentSha256?{intent,intentSha256:value.intentSha256}:null;
}
export function currentVm2RecoveryRequest(b:Vm2RecoveryLaunchSignRequest,now=Date.now()):boolean{
  return Number.isSafeInteger(now)&&now>=b.intent.issuedAtMs&&now<b.intent.expiresAtMs;
}
export async function readVm2RecoveryPrivateRequest(r:Request,url:typeof recoverySignerUrl|typeof recoveryAuthorityUrl,token:unknown):Promise<Vm2RecoveryLaunchSignRequest|null>{
  const json=await readVm2PrivateJson(r,url,token);
  if(!json)return null;
  const b=await readVm2RecoveryLaunchSignRequest(json.value);
  return b&&json.raw===JSON.stringify(b)&&currentVm2RecoveryRequest(b)?b:null;
}
export function evidenceForVm2RecoveryLaunch(b:Vm2RecoveryLaunchSignRequest):Vm2RecoveryLaunchReservedEvidence{
  const i=b.intent,p=i.predecessor;
  return {state:"reserved-recovery-launch",intentSha256:b.intentSha256,policyRevision:i.policyRevision,expiresAtMs:i.expiresAtMs,
    priorGeneration:i.priorGeneration,predecessorOperationId:p.operationId,predecessorIntentSha256:p.intentSha256,
    hostQuiescentSha256:p.hostQuiescentSha256,terminalSha256:p.terminalSha256};
}
export function exactVm2RecoveryEvidence(x:unknown,b:Vm2RecoveryLaunchSignRequest):x is Vm2RecoveryLaunchReservedEvidence{
  const e=evidenceForVm2RecoveryLaunch(b);
  return exactVm2Keys(x,Object.keys(e))&&Object.entries(e).every(([k,v])=>x[k]===v);
}
export function makeVm2RecoveryLaunchRequest(url:typeof recoverySignerUrl|typeof recoveryAuthorityUrl,token:string,b:Vm2RecoveryLaunchSignRequest,signal:AbortSignal):Request{
  return new Request(url,{method:"POST",redirect:"manual",signal,headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(b)});
}
export async function handleVm2RecoveryLaunchAuthorityRequest(r:Request,token:unknown,authorize:(intent:Vm2RecoveryLaunchIntent,digest:string)=>Promise<boolean>):Promise<Response>{
  try{
    const b=await readVm2RecoveryPrivateRequest(r,recoveryAuthorityUrl,token);
    if(b&&!r.signal.aborted&&currentVm2RecoveryRequest(b)&&await authorize(b.intent,b.intentSha256)===true&&
      !r.signal.aborted&&currentVm2RecoveryRequest(b))return vm2PrivateReply(evidenceForVm2RecoveryLaunch(b),200);
  }catch{}
  return vm2PrivateReply();
}
export async function readReservedVm2RecoveryLaunchThroughStub(stub:Readonly<{fetch(r:Request):Promise<Response>}>,token:string,payload:unknown,signal:AbortSignal):Promise<Vm2RecoveryLaunchReservedEvidence|null>{
  if(!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const b=await readVm2RecoveryLaunchSignRequest(payload);if(!b||!currentVm2RecoveryRequest(b)||signal.aborted)return null;
    const reply=await stub.fetch(makeVm2RecoveryLaunchRequest(recoveryAuthorityUrl,token,b,signal));
    if(reply.redirected){void reply.body?.cancel().catch(()=>undefined);return null;}
    const x=await offInstallPrivateReply(reply,signal,1024);
    return !signal.aborted&&currentVm2RecoveryRequest(b)&&exactVm2RecoveryEvidence(x,b)?x:null;
  }catch{return null;}
}
export async function signVm2RecoveryLaunchThroughBinding(binding:Readonly<{fetch(input:string,init:RequestInit):Promise<Response>}>|undefined,
  token:string|undefined,prepared:Vm2RecoveryLaunchSignRequest,signal:AbortSignal):Promise<string|null>{
  if(!binding||typeof token!=="string"||!matchesVm2LaunchPrivateToken(token,token)||signal.aborted)return null;
  try{
    const b=await readVm2RecoveryLaunchSignRequest(prepared);if(!b||!currentVm2RecoveryRequest(b)||signal.aborted)return null;
    const reply=await binding.fetch(recoverySignerUrl,{method:"POST",redirect:"manual",signal,
      headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(b)});
    if(reply.redirected){void reply.body?.cancel().catch(()=>undefined);return null;}
    const x=await offInstallPrivateReply(reply,signal,1024);
    return !signal.aborted&&currentVm2RecoveryRequest(b)&&exactVm2Keys(x,["signature"])&&typeof x.signature==="string"&&/^[a-f0-9]{128}$/u.test(x.signature)?x.signature:null;
  }catch{return null;}
}

export const recoverySignerPlacementUrl="https://vm2-launch-authority.internal/v3/recovery-placement";
export type Vm2RecoverySignerPlacementRequest=Readonly<{
  genesisBinding:Vm2LaunchBootBinding;request:Vm2RecoveryLaunchSignRequest;policyNotBeforeAtMs:number;issuerSpkiSha256:string;
}>;
export type Vm2RecoverySignerPlacementProof=Readonly<{placementSha256:string;grantSha256:string}>;
const RECOVERY_PLACEMENT_DOMAIN="mcp-vm2-recovery-signer-placement/v1\n";
export function isVm2RecoverySignerPlacementRequest(r:Pick<Request,"url"|"method">):boolean{
  return r.url===recoverySignerPlacementUrl&&r.method==="POST";
}
export async function readVm2RecoverySignerPlacementRequest(raw:unknown):Promise<Vm2RecoverySignerPlacementRequest|null>{
  if(!exactVm2Keys(raw,["genesisBinding","request","policyNotBeforeAtMs","issuerSpkiSha256"])||
    typeof raw.policyNotBeforeAtMs!=="number"||!Number.isSafeInteger(raw.policyNotBeforeAtMs)||raw.policyNotBeforeAtMs<=0||
    typeof raw.issuerSpkiSha256!=="string"||!HEX64.test(raw.issuerSpkiSha256))return null;
  const genesisBinding=readVm2LaunchBootBinding(raw.genesisBinding),request=await readVm2RecoveryLaunchSignRequest(raw.request);
  if(!genesisBinding||!request||raw.policyNotBeforeAtMs>request.intent.issuedAtMs)return null;
  const target=request.intent.binding;
  const stable=(b:Vm2LaunchBootBinding)=>Object.fromEntries(Object.entries(b).filter(([k])=>!["sourceCommit","archiveSha256","unitSha256"].includes(k)));
  // Never permit identity, key, client, profile, slot, or launcher changes through placement.
  // A new release must change both source and archive; unit-only swaps aren't a release.
  if(JSON.stringify(stable(genesisBinding))!==JSON.stringify(stable(target))||
    (JSON.stringify(genesisBinding)!==JSON.stringify(target)&&(genesisBinding.sourceCommit===target.sourceCommit||
      genesisBinding.archiveSha256===target.archiveSha256)))return null;
  return {genesisBinding,request,policyNotBeforeAtMs:raw.policyNotBeforeAtMs,issuerSpkiSha256:raw.issuerSpkiSha256};
}
export async function vm2RecoverySignerPlacementRequestSha256(q:Vm2RecoverySignerPlacementRequest):Promise<string>{
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(RECOVERY_PLACEMENT_DOMAIN+JSON.stringify(q)))),
    v=>v.toString(16).padStart(2,"0")).join("");
}
function validVm2RecoverySignerPlacementProof(x:unknown):x is Vm2RecoverySignerPlacementProof{
  return exactVm2Keys(x,["placementSha256","grantSha256"])&&typeof x.placementSha256==="string"&&HEX64.test(x.placementSha256)&&
    x.placementSha256!=="0".repeat(64)&&typeof x.grantSha256==="string"&&HEX64.test(x.grantSha256)&&x.grantSha256!=="0".repeat(64);
}
export async function vm2RecoverySignerPlacementEvidence(x:unknown,q:Vm2RecoverySignerPlacementRequest):Promise<Vm2RecoverySignerPlacementProof|null>{
  if(!exactVm2Keys(x,["state","requestSha256","placementSha256","grantSha256"])||x.state!=="recovery-placement-verified"||
    x.requestSha256!==await vm2RecoverySignerPlacementRequestSha256(q))return null;
  const proof={placementSha256:x.placementSha256,grantSha256:x.grantSha256};
  return validVm2RecoverySignerPlacementProof(proof)?proof:null;
}
export async function handleVm2RecoverySignerPlacementRequest(r:Request,token:unknown,
  read:(q:Vm2RecoverySignerPlacementRequest)=>Promise<Vm2RecoverySignerPlacementProof|null>):Promise<Response>{
  try{
    const json=await readVm2PrivateJson(r,recoverySignerPlacementUrl,token),q=json&&await readVm2RecoverySignerPlacementRequest(json.value);
    if(!json||!q||json.raw!==JSON.stringify(q)||r.signal.aborted||!currentVm2RecoveryRequest(q.request))return vm2PrivateReply();
    const proof=await read(q);
    if(!validVm2RecoverySignerPlacementProof(proof)||r.signal.aborted||!currentVm2RecoveryRequest(q.request))return vm2PrivateReply();
    const requestSha256=await vm2RecoverySignerPlacementRequestSha256(q);
    return !r.signal.aborted&&currentVm2RecoveryRequest(q.request)?vm2PrivateReply({state:"recovery-placement-verified",requestSha256,...proof},200):vm2PrivateReply();
  }catch{return vm2PrivateReply();}
}
export async function readVm2RecoverySignerPlacementThroughStub(stub:Readonly<{fetch(r:Request):Promise<Response>}>,
  token:string,payload:unknown,signal:AbortSignal):Promise<unknown>{
  try{
    const q=await readVm2RecoverySignerPlacementRequest(payload);
    if(!q||!matchesVm2LaunchPrivateToken(token,token)||signal.aborted||!currentVm2RecoveryRequest(q.request))return null;
    const reply=await stub.fetch(new Request(recoverySignerPlacementUrl,{method:"POST",redirect:"manual",signal,
      headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(q)}));
    if(reply.redirected){void reply.body?.cancel().catch(()=>undefined);return null;}
    const x=await offInstallPrivateReply(reply,signal,1024);
    return !signal.aborted&&currentVm2RecoveryRequest(q.request)&&await vm2RecoverySignerPlacementEvidence(x,q)?x:null;
  }catch{return null;}
}
