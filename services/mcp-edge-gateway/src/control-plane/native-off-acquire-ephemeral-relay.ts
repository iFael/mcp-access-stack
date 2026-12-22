import { isVm2LaunchDigest, readVm2OffAcquirePlan, vm2OffAcquirePlanSha256,
  type Vm2OffAcquirePlan } from "@vs-code-gpt/shared/browser-only-launch-contract";

type Stage = "enqueue" | "claim" | "finish";
export type OffAcquireReceipt = Readonly<{
  version: 1; status: "candidate-verified-off"; operationId: string;
  planSha256: string; artifact: Vm2OffAcquirePlan["artifact"]; catalogContractRevision: string; candidate: string;
}>;
export type OffAcquireStateAuthority = (tx: DurableObjectTransaction, plan: Vm2OffAcquirePlan, planSha256: string,
  stage: Stage, result?: OffAcquireReceipt) => Promise<boolean>;
type Offer = {
  readonly requestId: string;
  readonly plan: Vm2OffAcquirePlan;
  readonly planSha256: string;
  readonly signature: string;
  readonly signal: AbortSignal;
  downloadUrl: string | undefined;
  phase: "waiting" | "claiming" | "claimed" | "finishing";
  finish(result: OffAcquireReceipt | null): void;
};
const MAX_URI = 4096;
const MAX_FRAME = 8192;
const SIGNATURE = /^[a-f0-9]{128}$/u;
const H = /^[a-z0-9.-]+$/u;
const ALLOW = [".blob.core.windows.net", ".actions.githubusercontent.com", ".githubusercontent.com"];
const noop = () => new Response(null,{status:204,headers:{"cache-control":"no-store"}});
const hidden = () => new Response(null,{status:404,headers:{"cache-control":"no-store"}});
const encoder = new TextEncoder();
function exact(raw: unknown, keys: readonly string[]): raw is Record<string,unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw) &&
    Object.keys(raw).length === keys.length && keys.every(k => Object.hasOwn(raw,k));
}
export function isOfficialVm2ArtifactLocation(raw:unknown): raw is string {
  if(typeof raw !== "string" || !raw || raw.length > MAX_URI || !/^[\x21-\x7e]+$/u.test(raw)) return false;
  // Do not normalize away backslashes, userinfo, explicit empty queries or
  // fragments before checking. Preserve the exact GitHub bytes for the key.
  if(!raw.startsWith("https://")||raw.includes("\\")||raw.includes("#"))return false;
  const authority=/^https:\/\/([a-z0-9.-]+)(?::443)?\/(?:[^?#]*)\?[^#]+$/u.exec(raw)?.[1];
  if(!authority||!H.test(authority)||authority.startsWith(".")||authority.includes("..")||
    !ALLOW.some(suffix=>authority.endsWith(suffix)&&authority.length>suffix.length))return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash && !!u.search &&
      u.hostname === authority;
  } catch { return false; }
}
async function sha(raw:string):Promise<string>{
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(raw)))]
    .map(byte=>byte.toString(16).padStart(2,"0")).join("");
}
function readReceipt(raw:unknown,offer:Offer):OffAcquireReceipt|null{
  if(!exact(raw,["version","status","operationId","planSha256","artifact","catalogContractRevision","candidate"])||
    raw.catalogContractRevision!==offer.plan.catalogContractRevision||
    raw.version!==1||raw.status!=="candidate-verified-off"||raw.operationId!==offer.plan.operationId||
    raw.planSha256!==offer.planSha256||!exact(raw.artifact,Object.keys(offer.plan.artifact))||
    !Object.entries(offer.plan.artifact).every(([k,v])=>(raw.artifact as Record<string,unknown>)[k]===v)||
    raw.candidate!=="candidate-"+offer.plan.artifact.sourceCommit+"-"+offer.plan.artifact.archiveSha256.slice(0,16))return null;
  return Object.freeze({version:1,status:"candidate-verified-off",operationId:offer.plan.operationId,planSha256:offer.planSha256,
    artifact:offer.plan.artifact,catalogContractRevision:offer.plan.catalogContractRevision,candidate:raw.candidate});
}

/** The download Location is an ephemeral artifact credential. It is never
 * part of a durable mailbox, storage transaction arguments, errors or
 * results. Process loss can lose the delivery, never replay one. HTTPS
 * boundary is the existing fixed bearer-protected VM2 relay ingress. */
export class Vm2EphemeralOffAcquireRelay {
  #offer: Offer | undefined;
  #planning = false;
  constructor(private readonly storage: DurableObjectStorage, private readonly authorize?:OffAcquireStateAuthority) {}
  outstanding():boolean {return !!this.#offer || this.#planning;}
  #live(o:Offer):boolean {
    return this.#offer===o&&!o.signal.aborted&&Date.now()>=o.plan.issuedAtMs&&Date.now()<o.plan.expiresAtMs;
  }

  async deliver(rawPlan:unknown,signature:string,downloadUrl:unknown,signal:AbortSignal):Promise<OffAcquireReceipt|null>{
    const plan=readVm2OffAcquirePlan(rawPlan), now=Date.now(), authorize=this.authorize;
    if(!plan||!authorize||this.outstanding()||signal.aborted||!SIGNATURE.test(signature)||
      !isOfficialVm2ArtifactLocation(downloadUrl)||now<plan.issuedAtMs||plan.expiresAtMs-now<6000)return null;
    this.#planning=true;
    try {
      const digest=await vm2OffAcquirePlanSha256(plan);
      if(!digest||!isVm2LaunchDigest(digest)||await sha(downloadUrl)!==plan.urlSha256||
        signal.aborted||Date.now()>=plan.expiresAtMs)return null;
      const queued=await this.storage.transaction(tx=>authorize(tx,plan,digest,"enqueue"));
      if(!queued||signal.aborted||Date.now()>=plan.expiresAtMs)return null;
      return await new Promise<OffAcquireReceipt|null>(resolve=>{
        const stop=()=>finish(null);
        const timer=setTimeout(stop,Math.max(0,plan.expiresAtMs-Date.now()));
        const finish=(result:OffAcquireReceipt|null)=>{
          if(this.#offer!==offer)return;
          this.#offer=undefined;
          offer.downloadUrl=undefined;
          clearTimeout(timer); signal.removeEventListener("abort",stop);
          resolve(result);
        };
        const offer:Offer={requestId:crypto.randomUUID(),plan,planSha256:digest,signature,signal,downloadUrl,phase:"waiting",finish};
        this.#offer=offer;
        signal.addEventListener("abort",stop,{once:true});
        if(!this.#live(offer))stop();
      });
    }catch{return null;}
    finally{this.#planning=false;}
  }

  /** Authenticated poll only. At most one caller sees the raw Location; a
   * failed acknowledgement cannot return it to the queue. */
  async poll(signal:AbortSignal):Promise<Response|null>{
    const o=this.#offer, authorize=this.authorize;
    if(!o||!authorize)return null;
    if(signal.aborted||!this.#live(o)||o.phase!=="waiting"||!o.downloadUrl)return noop();
    o.phase="claiming";
    try{
      const claimed=await this.storage.transaction(async tx=>{
        if(signal.aborted||!this.#live(o)||!await authorize(tx,o.plan,o.planSha256,"claim"))return false;
        if(signal.aborted||!this.#live(o))throw Error("VM2 acquisition authorization expired during claim");
        return true;
      });
      if(!claimed||signal.aborted||!this.#live(o)||!o.downloadUrl){o.finish(null);return noop();}
      o.phase="claimed";
      const bytes=encoder.encode(JSON.stringify({version:1,kind:"acquire-off-artifact",requestId:o.requestId,
        issuedAtMs:o.plan.issuedAtMs,expiresAtMs:o.plan.expiresAtMs,
        payload:{plan:o.plan,signature:o.signature,downloadUrl:o.downloadUrl}}));
      o.downloadUrl=undefined;
      if(!bytes.length||bytes.length>MAX_FRAME){o.finish(null);return noop();}
      return new Response(bytes,{status:200,headers:{"cache-control":"no-store","content-type":"application/json","pragma":"no-cache"}});
    }catch{o.finish(null);return noop();}
  }

  /** Only the exact authenticated host's current root-socket receipt can
   * settle. Once claimed, abort/timeouts are never turned into a new offer. */
  async finish(requestId:string,result:unknown,signal:AbortSignal):Promise<Response>{
    const o=this.#offer, authorize=this.authorize;
    if(!o||!authorize||!this.#live(o)||o.phase!=="claimed"||o.requestId!==requestId||signal.aborted)return hidden();
    const value=readReceipt(result,o);
    if(!value)return hidden();
    o.phase="finishing";
    try{
      const confirmed=await this.storage.transaction(async tx=>{
        if(signal.aborted||!this.#live(o)||!await authorize(tx,o.plan,o.planSha256,"finish",value))return false;
        if(signal.aborted||!this.#live(o))throw Error("VM2 acquisition receipt authorization expired");
        return true;
      });
      if(!confirmed||!this.#live(o)||signal.aborted){o.finish(null);return hidden();}
      o.finish(value);return noop();
    }catch{o.finish(null);return hidden();}
  }
}
