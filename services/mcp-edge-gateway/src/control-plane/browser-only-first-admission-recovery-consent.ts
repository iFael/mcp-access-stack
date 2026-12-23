import { verifyPinnedOwnerPassword } from "@mcp-access-stack/mcp-owner-auth";
import { readVm2FailedBeforePeerTerminal, readVm2LaunchBootBinding, vm2FailedBeforePeerTerminalSha256,
  type Vm2FailedBeforePeerTerminal, type Vm2LaunchBootBinding } from "@vs-code-gpt/shared/browser-only-launch-contract";
import { pendingBrowserOnlyEnrollmentKey, type AccountStorage } from "./account-store.js";
import { dashboardTransaction, reserveBrowserOnlyPasswordAttempt, type AdminStorage, type DeviceAdminDashboard } from "./device-admin-dashboard.js";
import { readPendingBrowserOnlyEnrollment, type PendingBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import { readCurrentNativeBrowserProviderConsent, nativeBrowserProviderAuthorityKey } from "./native-browser-provider-authority.js";
import type { BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";

const WINDOW=120_000, GRANT_WINDOW=600_000;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const DIGEST=/^[a-f0-9]{64}$/u;
const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const exact=(a:unknown,keys:readonly string[]):a is Record<string,unknown>=>!!a&&typeof a==="object"&&!Array.isArray(a)&&Object.keys(a).length===keys.length&&keys.every(k=>Object.hasOwn(a,k));
const positive=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
async function digest(value:unknown):Promise<string>{
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(value))))].map(x=>x.toString(16).padStart(2,"0")).join("");
}
/** The trusted composition callback must independently authenticate the durable
 * failed-before-peer terminal, exact physical host receipt and current boot
 * bindings, and prove no active lease/peer/challenge. Never construct this
 * capability from HTTP inputs or from a merely parsed terminal. */
export type FirstAdmissionRecoveryContext=Readonly<{
  terminal:Vm2FailedBeforePeerTerminal;binding:Vm2LaunchBootBinding;issuerSpkiSha256:string;placementSha256:string;
}>;
export type ReadFirstAdmissionRecoveryContext=(tx:AdminStorage,policy:BrowserOnlyInitialEnrollmentPolicy)=>Promise<FirstAdmissionRecoveryContext|null>;

export type FirstAdmissionRecoveryFacts=Readonly<{
  enrollmentOperationId:string;originalGrantExpiresAt:string;ownerUserId:string;credentialVersion:string;
  registrationId:string;nativeConsentOperationId:string;nativeConsentRevision:number;priorGeneration:number;
  oldOperationId:string;oldIntentSha256:string;hostQuiescentSha256:string;terminalSha256:string;
  binding:Vm2LaunchBootBinding;issuerSpkiSha256:string;placementSha256:string;ingressSha256:string;catalogContractRevision:string;
}>;
export type FirstAdmissionRecoveryGrant=Readonly<{
  version:1;kind:"first-admission-recovery";grantId:string;facts:FirstAdmissionRecoveryFacts;
  issuedAtMs:number;expiresAtMs:number;observedAtMs:number|null;
  state:"approved"|"reserved"|"consumed";reservedOperationId:string|null;reservedIntentSha256:string|null;reservedExpiresAtMs:number|null;
}>;
const key=(f:FirstAdmissionRecoveryFacts)=>"account:vm2-first-admission-recovery-grant:v1:"+f.registrationId+":"+f.oldOperationId;
const expiredKey=(row:FirstAdmissionRecoveryGrant)=>key(row.facts)+":expired:"+row.grantId;
const DRAFT="account:vm2-first-admission-recovery-draft:v1:auxiliary";
type Draft=Readonly<{operationId:string;issuedAtMs:number;expiresAtMs:number;confirmationDigest:string}>;

/** Never modifies the historical grant, stable consent, pin, or terminal. */
export async function firstAdmissionRecoveryFacts(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,context:FirstAdmissionRecoveryContext):Promise<FirstAdmissionRecoveryFacts|null>{
  const n=policy.nativeProvider,i=policy.deploymentIngress,s=policy.slot,now=Date.now();
  if(!n?.stillConfigured()||!i?.stillConfigured()||!pending.commitObservation||
    !positive(Date.parse(policy.expiresAt))||now<Date.parse(policy.expiresAt)||
    pending.grant.expiresAt!==policy.expiresAt||await tx.get(nativeBrowserProviderAuthorityKey(s.registrationId))!==undefined)return null;
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
  const t=readVm2FailedBeforePeerTerminal(context.terminal),b=readVm2LaunchBootBinding(context.binding);
  if(!consent||!t||!b||t.observedAtMs>now||!DIGEST.test(context.issuerSpkiSha256)||!DIGEST.test(context.placementSha256))return null;
  const f=consent.facts;
  if(t.observedAtMs<(consent.observedAtMs??Infinity)||
    b.ownerUserId!==f.ownerUserId||b.registrationId!==f.registrationId||b.runtimeId!==f.runtimeId||
    b.slotRevision!==f.slotRevision||b.keyFingerprint!==f.keyFingerprint||
    b.mcpClientId!==f.clientId||b.profileId!==f.profileId||b.browserProfile!==f.scope||
    b.sourceCommit!==n.sourceCommit||b.archiveSha256!==n.archiveSha256)return null;
  const terminalSha256=await vm2FailedBeforePeerTerminalSha256(t);
  if(!terminalSha256||!n.stillConfigured()||!i.stillConfigured())return null;
  return {enrollmentOperationId:pending.operationId,originalGrantExpiresAt:pending.grant.expiresAt,ownerUserId:f.ownerUserId,
    credentialVersion:f.credentialVersion,registrationId:f.registrationId,nativeConsentOperationId:consent.operationId,nativeConsentRevision:consent.revision,
    priorGeneration:t.connectionGeneration,oldOperationId:t.operationId,oldIntentSha256:t.intentSha256,
    hostQuiescentSha256:t.hostQuiescentSha256,terminalSha256,binding:b,issuerSpkiSha256:context.issuerSpkiSha256,
    placementSha256:context.placementSha256,ingressSha256:i.ingressSha256,catalogContractRevision:n.catalogContractRevision};
}
function readRow(raw:unknown,facts:FirstAdmissionRecoveryFacts):FirstAdmissionRecoveryGrant|null{
  if(!exact(raw,["version","kind","grantId","facts","issuedAtMs","expiresAtMs","observedAtMs","state","reservedOperationId","reservedIntentSha256","reservedExpiresAtMs"])||
    raw.version!==1||raw.kind!=="first-admission-recovery"||typeof raw.grantId!=="string"||!UUID.test(raw.grantId)||
    !equal(raw.facts,facts)||!positive(raw.issuedAtMs)||!positive(raw.expiresAtMs)||
    raw.issuedAtMs<Date.parse(facts.originalGrantExpiresAt)||raw.expiresAtMs<=raw.issuedAtMs||raw.expiresAtMs-raw.issuedAtMs>GRANT_WINDOW||
    (raw.observedAtMs!==null&&(!positive(raw.observedAtMs)||raw.observedAtMs<raw.issuedAtMs||raw.observedAtMs>=raw.expiresAtMs))||
    (raw.state==="approved"?raw.reservedOperationId!==null||raw.reservedIntentSha256!==null||raw.reservedExpiresAtMs!==null:
      ((raw.state!=="reserved"&&raw.state!=="consumed")||!positive(raw.observedAtMs)||typeof raw.reservedOperationId!=="string"||!UUID.test(raw.reservedOperationId)||raw.reservedOperationId===facts.oldOperationId||typeof raw.reservedIntentSha256!=="string"||!DIGEST.test(raw.reservedIntentSha256)||!positive(raw.reservedExpiresAtMs)||raw.reservedExpiresAtMs>raw.expiresAtMs||raw.reservedExpiresAtMs<=raw.issuedAtMs)))return null;
  return raw as FirstAdmissionRecoveryGrant;
}
export async function readFirstAdmissionRecoveryGrant(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,context:FirstAdmissionRecoveryContext):Promise<FirstAdmissionRecoveryGrant|null>{
  const facts=await firstAdmissionRecoveryFacts(tx,policy,pending,context);
  if(!facts)return null;
  const row=readRow(await tx.get(key(facts)),facts),now=Date.now();
  return row&&row.state!=="consumed"&&row.observedAtMs!==null&&row.observedAtMs<=now&&now<row.expiresAtMs?row:null;
}
export async function readReservedFirstAdmissionRecoveryGrant(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,context:FirstAdmissionRecoveryContext,nextOperationId:string,successorIntentSha256:string):Promise<FirstAdmissionRecoveryGrant|null>{
  const row=await readFirstAdmissionRecoveryGrant(tx,policy,pending,context);
  return row?.state==="reserved"&&row.reservedOperationId===nextOperationId&&row.reservedIntentSha256===successorIntentSha256&&row.reservedExpiresAtMs!==null&&Date.now()<row.reservedExpiresAtMs?row:null;
}
/** Commitment excludes mutable reservation state; includes observed owner grant.
 * Callers must resolve and verify the current row, not a proposed commitment. */
export async function firstAdmissionRecoveryGrantSha256(row:FirstAdmissionRecoveryGrant):Promise<string|null>{
  if(!readRow(row,row.facts)||row.observedAtMs===null)return null;
  return digest(["mcp-vm2-first-admission-recovery-grant/v1",row.version,row.kind,row.grantId,row.facts,
    row.issuedAtMs,row.expiresAtMs,row.observedAtMs]);
}
/** Same transaction as the successor reservation. Caller must recheck launch
 * ledger, configuration and quiescence. Never accept a proposed row as proof. */
export async function reserveFirstAdmissionRecoveryGrant(tx:AccountStorage,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,context:FirstAdmissionRecoveryContext,nextOperationId:string,successorIntentSha256:string,successorExpiresAtMs:number):Promise<boolean>{
  const row=await readFirstAdmissionRecoveryGrant(tx,policy,pending,context);
  if(!row||row.state!=="approved"||!UUID.test(nextOperationId)||nextOperationId===row.facts.oldOperationId||
    !DIGEST.test(successorIntentSha256)||!positive(successorExpiresAtMs)||Date.now()>=successorExpiresAtMs||successorExpiresAtMs>row.expiresAtMs)return false;
  await tx.put(key(row.facts),{...row,state:"reserved",reservedOperationId:nextOperationId,reservedIntentSha256:successorIntentSha256,reservedExpiresAtMs:successorExpiresAtMs} satisfies FirstAdmissionRecoveryGrant);
  if(Date.now()>=successorExpiresAtMs||!policy.nativeProvider?.stillConfigured()||!policy.deploymentIngress?.stillConfigured())
    throw new Error("vm2_first_admission_recovery_reservation_expired");
  return true;
}
/** Invoke BEFORE writing first durable admission, same transaction. No
 * post-expiry consumption to admit a peer, and no grant reuse on failure. */
export async function consumeFirstAdmissionRecoveryGrant(tx:AccountStorage,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,context:FirstAdmissionRecoveryContext,nextOperationId:string,successorIntentSha256:string):Promise<boolean>{
  const row=await readReservedFirstAdmissionRecoveryGrant(tx,policy,pending,context,nextOperationId,successorIntentSha256);
  if(!row)return false;
  await tx.put(key(row.facts),{...row,state:"consumed"} satisfies FirstAdmissionRecoveryGrant);
  if(row.reservedExpiresAtMs===null||Date.now()>=Math.min(row.expiresAtMs,row.reservedExpiresAtMs)||!policy.nativeProvider?.stillConfigured()||!policy.deploymentIngress?.stillConfigured())
    throw new Error("vm2_first_admission_recovery_consumption_expired");
  return true;
}

export class BrowserOnlyFirstAdmissionRecoveryConsent{
  constructor(private readonly storage:AdminStorage,private readonly owner:DeviceAdminDashboard,
    private readonly policy:()=>BrowserOnlyInitialEnrollmentPolicy|null,
    private readonly readContext:ReadFirstAdmissionRecoveryContext,
    private readonly runMutation:<T>(work:()=>Promise<T>)=>Promise<T>){}
  private async readCurrent(tx:AdminStorage,request:Request){
    const p=this.policy();
    if(!p?.nativeProvider||request.signal.aborted)return null;
    const actor=await this.owner.readBrowserOnlyConnectionOwner(tx,request,p.slot);
    if(!actor)return null;
    const pending=await readPendingBrowserOnlyEnrollment(await tx.get(pendingBrowserOnlyEnrollmentKey(p.slot.registrationId)),p.slot);
    const context=pending&&await this.readContext(tx,p);
    const facts=pending&&context&&await firstAdmissionRecoveryFacts(tx,p,pending,context);
    if(!facts||actor.userId!==facts.ownerUserId||actor.credentialVersion!==facts.credentialVersion)return null;
    const raw=await tx.get(key(facts));
    const grant=raw===undefined?null:readRow(raw,facts);
    if((raw!==undefined&&!grant)||Date.now()>=actor.expiresAt||request.signal.aborted||
      !p.nativeProvider.stillConfigured()||!p.deploymentIngress?.stillConfigured())return null;
    return {p,actor,facts,grant};
  }

  private async load(tx:AdminStorage,request:Request){
    const current=await this.readCurrent(tx,request);
    if(!current)return null;
    const {grant}=current;
    // An unwitnessed, reserved or consumed row is not evidence of a safely
    // unused grant. Only the original verified failed context can renew one.
    if(grant&&(grant.state!=="approved"||grant.observedAtMs===null||Date.now()<grant.expiresAtMs))return null;
    return current;
  }

  private hash(state:NonNullable<Awaited<ReturnType<BrowserOnlyFirstAdmissionRecoveryConsent["load"]>>>,draft:Omit<Draft,"confirmationDigest">){
    return digest(["mcp-vm2-first-admission-recovery-consent/v2",state.facts,state.actor,state.grant,
      draft.operationId,draft.issuedAtMs,draft.expiresAtMs]);
  }

  async describe(request:Request){
    try{
      const transact=dashboardTransaction(this.storage);
      if(!transact)return null;
      return await transact(async tx=>{
        const current=await this.readCurrent(tx,request);
        if(!current)return null;
        const {grant,facts}=current,now=Date.now();
        const clientId=facts.binding.mcpClientId;
        if(!grant)return {status:"not-requested",clientId} as const;
        if(grant.state!=="approved"||grant.observedAtMs===null||grant.observedAtMs>now)return null;
        const status=now<grant.expiresAtMs?"approved-unreserved":"expired-unreserved";
        return {status,clientId,expiresAtMs:grant.expiresAtMs} as const;
      });
    }catch{return null;}
  }
  async begin(request:Request){
    const transact=dashboardTransaction(this.storage);if(!transact)return null;
    return transact(async tx=>{
      const state=await this.load(tx,request);if(!state)return null;
      const now=Date.now(),draft={operationId:crypto.randomUUID(),issuedAtMs:now,expiresAtMs:Math.min(now+WINDOW,state.actor.expiresAt)};
      const confirmationDigest=await this.hash(state,draft);
      if(request.signal.aborted||Date.now()>=draft.expiresAtMs)return null;
      await tx.put(DRAFT,{...draft,confirmationDigest} satisfies Draft);
      return {...draft,confirmationDigest,facts:state.facts,renewal:state.grant!==null};
    });
  }
  async confirm(request:Request,id:string,supplied:string|null,password:string|null):Promise<"recorded"|"denied"|"unconfirmed">{
    if(!UUID.test(id)||!supplied||!DIGEST.test(supplied)||!password||password.length>2048)return "denied";
    const transact=dashboardTransaction(this.storage);if(!transact)return "denied";
    let attempted=false;
    const current=async(tx:AdminStorage)=>{
      const state=await this.load(tx,request),draft=await tx.get<Draft>(DRAFT),now=Date.now();
      if(!state||!draft||draft.operationId!==id||draft.confirmationDigest!==supplied||!positive(draft.issuedAtMs)||
        !positive(draft.expiresAtMs)||now<draft.issuedAtMs||now>=draft.expiresAtMs||draft.expiresAtMs-draft.issuedAtMs>WINDOW||
        draft.expiresAtMs>state.actor.expiresAt||await this.hash(state,draft)!==supplied||request.signal.aborted)return null;
      return {state,draft};
    };
    try{
      if(!await transact(async tx=>{const c=await current(tx);return c&&reserveBrowserOnlyPasswordAttempt(tx,
        "vm2-first-admission-recovery-password-budget:v1:"+c.state.actor.userId,c.draft.expiresAtMs);}))return "denied";
      const committed=await this.runMutation(()=>transact(async tx=>{
        const c=await current(tx);
        if(!c||!await verifyPinnedOwnerPassword(tx,c.state.actor.userId,c.state.actor.credentialVersion,password))return null;
        const after=await current(tx);
        if(!after||!equal(after.state.facts,c.state.facts))return null;
        const now=Date.now();
        if(now>=c.draft.expiresAtMs||request.signal.aborted||!after.state.p.nativeProvider?.stillConfigured()||
          !after.state.p.deploymentIngress?.stillConfigured())return null;
        const row:FirstAdmissionRecoveryGrant={version:1,kind:"first-admission-recovery",grantId:id,facts:c.state.facts,
          issuedAtMs:now,expiresAtMs:now+GRANT_WINDOW,observedAtMs:null,state:"approved",reservedOperationId:null,reservedIntentSha256:null,reservedExpiresAtMs:null};
        const expired=after.state.grant;
        if(expired&&(expired.grantId===id||await tx.get(expiredKey(expired))!==undefined))return null;
        attempted=true;
        // Preserve the original unused decision in the same transaction as
        // the new, separately observed owner approval.
        if(expired)await tx.put(expiredKey(expired),expired);
        await tx.put(key(row.facts),row);await tx.delete(DRAFT);
        if(Date.now()>=c.draft.expiresAtMs||request.signal.aborted)throw new Error("vm2_recovery_consent_expired");
        return {row,draft:c.draft};
      }));
      if(!committed)return "denied";
      // Distinct durable observation; the unwitnessed grant is unusable.
      const observed=await this.runMutation(()=>transact(async tx=>{
        const p=this.policy(),now=Date.now();
        if(!p?.nativeProvider||now>=committed.draft.expiresAtMs||request.signal.aborted)return false;
        const actor=await this.owner.readBrowserOnlyConnectionOwner(tx,request,p.slot);
        const pending=await readPendingBrowserOnlyEnrollment(await tx.get(pendingBrowserOnlyEnrollmentKey(p.slot.registrationId)),p.slot);
        const context=pending&&await this.readContext(tx,p);
        const facts=pending&&context&&await firstAdmissionRecoveryFacts(tx,p,pending,context);
        if(!actor||actor.userId!==committed.row.facts.ownerUserId||actor.credentialVersion!==committed.row.facts.credentialVersion||
          !facts||!equal(facts,committed.row.facts)||!equal(await tx.get(key(facts)),committed.row))return false;
        await tx.put(key(facts),{...committed.row,observedAtMs:now} satisfies FirstAdmissionRecoveryGrant);
        if(Date.now()>=committed.draft.expiresAtMs||request.signal.aborted||!p.nativeProvider.stillConfigured()||
          !p.deploymentIngress?.stillConfigured())throw new Error("vm2_recovery_consent_observation_expired");
        return true;
      }));
      return observed?"recorded":"unconfirmed";
    }catch{return attempted?"unconfirmed":"denied";}
  }
}

