import { verifyPinnedOwnerPassword } from "@mcp-access-stack/mcp-owner-auth";
import { pendingBrowserOnlyEnrollmentKey } from "./account-store.js";
import { dashboardTransaction,reserveBrowserOnlyPasswordAttempt,type AdminStorage,type DeviceAdminDashboard } from "./device-admin-dashboard.js";
import { readPendingBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import { nativeProviderConsentFacts,readCurrentNativeBrowserProviderConsent,readNativeConsentRow,NATIVE_BROWSER_PROVIDER_CONSENT_KEY,type NativeBrowserProviderConsent } from "./native-browser-provider-authority.js";
import { isCurrentBrowserOnlyInitialEnrollmentPolicy,type BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";

const DRAFT="account:browser-only-native-consent-draft:v1:auxiliary",WINDOW=120_000;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const DIGEST=/^[a-f0-9]{64}$/u;
type Action="approve"|"revoke";
type Draft=Readonly<{operationId:string,action:Action,issuedAtMs:number,expiresAtMs:number,confirmationDigest:string}>;
async function digest(x:unknown):Promise<string>{
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(x))))].map(x=>x.toString(16).padStart(2,"0")).join("");
}
function same(a:unknown,b:unknown):boolean{return JSON.stringify(a)===JSON.stringify(b);}
/** Separate single owner decision, no origin list or per-release browser approval.
 * Revocation applies immediately, even after the historical enrollment window. */
export class BrowserOnlyNativeProviderConsent{
  constructor(private readonly storage:AdminStorage,private readonly owner:DeviceAdminDashboard,
    private readonly getPolicy:()=>BrowserOnlyInitialEnrollmentPolicy|null,
    private readonly runMutation:<T>(work:()=>Promise<T>)=>Promise<T>){}
  private async load(tx:AdminStorage,request:Request,action:Action){
    const policy=this.getPolicy();
    if(!policy?.nativeProvider||request.signal.aborted||
       (action==="approve"&&!isCurrentBrowserOnlyInitialEnrollmentPolicy(policy)))return null;
    const actor=await this.owner.readBrowserOnlyConnectionOwner(tx,request,policy.slot);
    if(!actor)return null;
    const enrollment=await readPendingBrowserOnlyEnrollment(await tx.get(pendingBrowserOnlyEnrollmentKey(policy.slot.registrationId)),policy.slot);
    const facts=enrollment&&await nativeProviderConsentFacts(tx,policy,enrollment);
    if(!facts||actor.userId!==facts.ownerUserId||actor.credentialVersion!==facts.credentialVersion)return null;
    const raw=await tx.get(NATIVE_BROWSER_PROVIDER_CONSENT_KEY),prior=readNativeConsentRow(raw,facts);
    if(raw!==undefined&&!prior)return null;
    // No routine reapproval after a stable consent has been observed.
    if(action==="approve"&&prior?.state==="approved"||action==="revoke"&&prior?.state!=="approved")return null;
    const now=Date.now();
    return now<actor.expiresAt?{policy,actor,facts,prior}:null;
  }
  private hash(state:NonNullable<Awaited<ReturnType<BrowserOnlyNativeProviderConsent["load"]>>>,draft:Omit<Draft,"confirmationDigest">){
    return digest(["mcp-native-browser-provider-consent/v1",state.facts,state.actor,state.prior??null,draft.operationId,
      draft.action,draft.issuedAtMs,draft.expiresAtMs]);
  }
  async begin(request:Request,action:Action){
    const transact=dashboardTransaction(this.storage);if(!transact)return null;
    return transact(async tx=>{
      const state=await this.load(tx,request,action);if(!state)return null;
      const now=Date.now();
      const draft={operationId:crypto.randomUUID(),action,issuedAtMs:now,
        expiresAtMs:Math.min(now+WINDOW,state.actor.expiresAt,...(action==="approve"?[Date.parse(state.policy.expiresAt)]:[]))};
      const confirmationDigest=await this.hash(state,draft);
      if(request.signal.aborted||Date.now()>=draft.expiresAtMs)return null;
      await tx.put(DRAFT,{...draft,confirmationDigest} satisfies Draft);
      return {...draft,confirmationDigest,facts:state.facts};
    });
  }
  /** This is an observation of the already approved row, never a second approval. */
  async readObservedApproval(request: Request, operationId: string, keyFingerprint: string): Promise<number | null> {
    if (request.method !== "GET" || request.signal.aborted || !UUID.test(operationId) || !DIGEST.test(keyFingerprint)) return null;
    const transact = dashboardTransaction(this.storage);
    if (!transact) return null;
    try {
      return await transact(async tx => {
        const policy = this.getPolicy();
        if (!policy?.nativeProvider || !policy.deploymentIngress) return null;
        const actor = await this.owner.readBrowserOnlyConnectionOwner(tx, request, policy.slot);
        if (!actor) return null;
        const pending = await readPendingBrowserOnlyEnrollment(
          await tx.get(pendingBrowserOnlyEnrollmentKey(policy.slot.registrationId)), policy.slot);
        if (!pending || pending.pin.keyFingerprint !== keyFingerprint) return null;
        const consent = await readCurrentNativeBrowserProviderConsent(tx, policy, pending);
        if (!consent || consent.operationId !== operationId || consent.facts.ownerUserId !== actor.userId ||
            consent.facts.credentialVersion !== actor.credentialVersion || Date.now() >= actor.expiresAt ||
            request.signal.aborted || !policy.nativeProvider.stillConfigured() ||
            !policy.deploymentIngress.stillConfigured()) return null;
        return consent.observedAtMs;
      });
    } catch { return null; }
  }
  async confirm(request:Request,action:Action,id:string,supplied:string|null,password:string|null):Promise<"recorded"|"denied"|"unconfirmed">{
    if(!UUID.test(id)||!supplied||!DIGEST.test(supplied)||!password||password.length>2048)return "denied";
    const transact=dashboardTransaction(this.storage);if(!transact)return "denied";
    let attempted=false;
    const current=async(tx:AdminStorage)=>{
      const state=await this.load(tx,request,action),draft=await tx.get<Draft>(DRAFT),now=Date.now();
      if(!state||!draft||draft.action!==action||draft.operationId!==id||draft.confirmationDigest!==supplied||
         !Number.isSafeInteger(draft.issuedAtMs)||!Number.isSafeInteger(draft.expiresAtMs)||
         now<draft.issuedAtMs||now>=draft.expiresAtMs||draft.expiresAtMs-draft.issuedAtMs>WINDOW||
         draft.expiresAtMs>state.actor.expiresAt||await this.hash(state,draft)!==supplied||request.signal.aborted)return null;
      return {state,draft};
    };
    try{
      if(!await transact(async tx=>{const c=await current(tx);return c&&reserveBrowserOnlyPasswordAttempt(tx,
        "browser-only-native-consent-password-budget:v1:"+c.state.actor.userId,c.draft.expiresAtMs);}))return "denied";
      const committed=await this.runMutation(()=>transact(async tx=>{
        const c=await current(tx);if(!c||!await verifyPinnedOwnerPassword(tx,c.state.actor.userId,c.state.actor.credentialVersion,password))return null;
        const afterPassword=await current(tx);
        if(!afterPassword||!same(afterPassword.state.facts,c.state.facts)||!same(afterPassword.state.prior,c.state.prior))return null;
        const now=Date.now(),revision=(c.state.prior?.revision??0)+1;
        if(!Number.isSafeInteger(revision)||now>=c.draft.expiresAtMs||now>=afterPassword.state.actor.expiresAt||request.signal.aborted||
           !afterPassword.state.policy.nativeProvider?.stillConfigured()||!afterPassword.state.policy.deploymentIngress?.stillConfigured())return null;
        const row:NativeBrowserProviderConsent={version:1,state:action==="approve"?"approved":"revoked",
          operationId:id,revision,facts:c.state.facts,decidedAtMs:now,observedAtMs:null};
        attempted=true;await tx.put(NATIVE_BROWSER_PROVIDER_CONSENT_KEY,row);await tx.delete(DRAFT);
        if(Date.now()>=c.draft.expiresAtMs||request.signal.aborted)throw new Error("native_consent_expired");
        return {row,draft:c.draft};
      }));
      if(!committed)return "denied";
      const observed=await this.runMutation(()=>transact(async tx=>{
        const policy=this.getPolicy(),now=Date.now();
        if(!policy?.nativeProvider||now>=committed.draft.expiresAtMs||request.signal.aborted)return false;
        const actor=await this.owner.readBrowserOnlyConnectionOwner(tx,request,policy.slot);
        const enrollment=await readPendingBrowserOnlyEnrollment(await tx.get(pendingBrowserOnlyEnrollmentKey(policy.slot.registrationId)),policy.slot);
        const facts=enrollment&&await nativeProviderConsentFacts(tx,policy,enrollment);
        if(!actor||actor.userId!==committed.row.facts.ownerUserId||actor.credentialVersion!==committed.row.facts.credentialVersion||
          !facts||!same(facts,committed.row.facts)||!same(await tx.get(NATIVE_BROWSER_PROVIDER_CONSENT_KEY),committed.row))return false;
        await tx.put(NATIVE_BROWSER_PROVIDER_CONSENT_KEY,{...committed.row,observedAtMs:now} satisfies NativeBrowserProviderConsent);
        if(Date.now()>=committed.draft.expiresAtMs||request.signal.aborted||!policy.nativeProvider.stillConfigured()||
           !policy.deploymentIngress?.stillConfigured())throw new Error("native_consent_observation_expired");
        return true;
      }));
      return observed?"recorded":"unconfirmed";
    }catch{return attempted?"unconfirmed":"denied";}
  }
}
