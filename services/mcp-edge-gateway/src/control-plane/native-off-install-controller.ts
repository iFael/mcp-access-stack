import { vm2OffInstallIntentSha256, readVm2OffInstallIntent, readVm2OffPrepareIntent,
  vm2OffPrepareIntentSha256, type Vm2LaunchBootAuthority, type Vm2OffAcquirePlan, type Vm2OffPrepareIntent,
  type Vm2OffInstallIntent } from "@vs-code-gpt/shared/browser-only-launch-contract";
import type { AccountStorage } from "./account-store.js";
import { type BrowserOnlyLaunchRelay, type LaunchRelayReleaseQuery, type OffInstallRelayAuthorize, type OffPrepareResult,
  Vm2LaunchRelayUncertain } from "./browser-only-launch-relay.js";
import { readCurrentVm2NativeOffIntentInTransaction, readVm2LaunchSlotCursorInTransaction,
  readVm2NativeBootWitnessInTransaction, recordVm2NativeLaunchReceipt } from "./browser-only-launch-intent.js";
import {
  claimNativeOffInstallDispatch, readClaimedNativeOffInstall, readReservedNativeOffInstall,
  readNativeBrowserProviderAuthority,
  recordNativeOffInstallResult, recordNativeProviderPreinstallGrant, reserveNativeOffInstall,
} from "./native-browser-provider-authority.js";
import { browserOnlyAuthenticatedProofChallengeKey, readBrowserOnlyLaunchProofCursor,
  readCurrentObservedBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import { readNativeApprovedArtifact, type BrowserOnlyInitialEnrollmentPolicy, type NativeApprovedArtifact } from "./runtime.js";

type Read = Pick<AccountStorage,"get">;
type Store = AccountStorage & {transaction<T>(work:(tx:AccountStorage)=>Promise<T>):Promise<T>};
type Signer = (issue:Readonly<{intent:Vm2OffInstallIntent;intentSha256:string}>,signal:AbortSignal)=>Promise<string|null>;
/** Only the independently verified VM1 automatic approval/attestation producer
 * may create this port object. A webhook locator, publisher OIDC request, root
 * grant echo or plain user-supplied artifact is not a plan. Nothing here makes
 * this property accessible to /mcp or the public rotation-receipt route. */
export type NativeOffInstallApprovedSource = Readonly<{
  readCurrent(tx:Read):Promise<Readonly<{
    artifact:NativeApprovedArtifact; expectedBoot:Vm2LaunchBootAuthority; catalogContractRevision:string;
    priorIntentSha256:string;priorGeneration:number;expiresAtMs:number;
    acquisition?:Readonly<{plan:Vm2OffAcquirePlan;planSha256:string;candidate:string}>;
  }>|null>;
}>;
type Plan = NonNullable<Awaited<ReturnType<NativeOffInstallApprovedSource["readCurrent"]>>>;
type WorkRow = Readonly<{
  source:NativeOffInstallApprovedSource;plan:Plan;query:LaunchRelayReleaseQuery;signal:AbortSignal;quiescent:()=>boolean;
}>;
type Effect = Readonly<{ intent:Vm2OffInstallIntent;digest:string }>;
type Prep = Readonly<{ intent:Vm2OffPrepareIntent;digest:string }>;
type PreparedGrant = Extract<OffPrepareResult,{status:"pending-prepared"}>;
type PrepRow = Readonly<{version:1;state:"reserved"|"submitted"|"pending-prepared";intent:Vm2OffPrepareIntent;
  intentSha256:string;completionExpiresAtMs:number;receipt:PreparedGrant|null }>;
const prepKey=(acquireSha:string)=>"account:vm2-native-off-prepare:v1:"+acquireSha;
type Outcome = "denied"|"installed-off"|"reconciliation-required";
type Fence = Readonly<{version:1;state:"reserved"|"submitted"|"installed-off";intent:Vm2OffInstallIntent;
  digest:string;completionExpiresAtMs:number}>;
const FENCE_KEY="account:vm2-native-off-install-active:v1:auxiliary";
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const H64=/^[0-9a-f]{64}$/u;
const SIGNATURE=/^[0-9a-f]{128}$/u;

async function readFence(tx:Read):Promise<Fence|undefined|null>{
  const raw=await tx.get<unknown>(FENCE_KEY);
  if(raw===undefined)return undefined;
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||
    Object.keys(raw).sort().join(",")!=="completionExpiresAtMs,digest,intent,state,version")return null;
  const row=raw as Record<string,unknown>,i=readVm2OffInstallIntent(row.intent);
  return row.version===1&&i&&typeof row.digest==="string"&&H64.test(row.digest)&&
    await vm2OffInstallIntentSha256(i)===row.digest&&row.completionExpiresAtMs===i.expiresAtMs+240_000&&
    (row.state==="reserved"||row.state==="submitted"||row.state==="installed-off")
    ? {version:1,state:row.state,intent:i,digest:row.digest,completionExpiresAtMs:i.expiresAtMs+240_000}:null;
}
const sameEffect=(f:Fence|null|undefined,e:Effect)=>
  !!f&&f.digest===e.digest&&same(f.intent,e.intent);

async function wait(ms:number,signal:AbortSignal):Promise<void>{
  if(signal.aborted||ms<=0)return;
  return new Promise(resolve=>{
    const finish=()=>{clearTimeout(timer);signal.removeEventListener("abort",finish);resolve();};
    const timer=setTimeout(finish,ms);signal.addEventListener("abort",finish,{once:true});
    if(signal.aborted)finish();
  });
}

/** Source -> immutable prepin -> private issuer -> one claimed host job ->
 * read-only terminal reconciliation. Source/digest locks survive crashes after
 * reservation; waking a caller never redispatches an ambiguous operation. */
export function createNativeOffInstallController(storage:Store,relay:BrowserOnlyLaunchRelay,
  policyNow:()=>BrowserOnlyInitialEnrollmentPolicy|null,sign:Signer,enabled:()=>boolean,
  signPrepare:(body:Readonly<{intent:Vm2OffPrepareIntent;intentSha256:string}>,signal:AbortSignal)=>Promise<string|null>) {
  let current:WorkRow|undefined;
  let effect:Effect|undefined;
  let preparation:Prep|undefined;
  let busy=false;
  const live=(job:WorkRow)=>current===job&&enabled()&&!job.signal.aborted&&job.quiescent()&&Date.now()<job.plan.expiresAtMs;
  const approved=async(tx:Read,job:WorkRow)=>live(job)&&same(await job.source.readCurrent(tx),job.plan)&&live(job);
  async function authority(tx:Read,job:WorkRow,e:Effect){
    if(!await approved(tx,job))return null;
    const policy=policyNow(),pending=policy&&await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
    if(!policy||!pending||!live(job))return null;
    const prior=await readCurrentVm2NativeOffIntentInTransaction(tx,e.intent.priorIntentSha256,e.intent.priorGeneration);
    if(!prior||!same(prior,job.query.priorIntent)||!same(prior,e.intent.priorIntent))return null;
    return {policy,pending,quiescent:()=>live(job)&&effect===e,verifyPriorOff:async (read:Read,intent:Vm2OffInstallIntent)=>
      live(job)&&effect===e&&same(intent,e.intent)&&same(await readCurrentVm2NativeOffIntentInTransaction(read,
        intent.priorIntentSha256,intent.priorGeneration),intent.priorIntent)};
  }

  function matchesCandidate(job:WorkRow,prep:Prep):boolean{
    const ac=job.plan.acquisition;
    return !!ac&&prep.intent.acquisitionOperationId===ac.plan.operationId&&prep.intent.acquisitionPlanSha256===ac.planSha256&&
      prep.intent.priorIntentSha256===job.query.priorIntentSha256&&prep.intent.priorGeneration===job.query.priorGeneration&&
      same(prep.intent.priorIntent,job.query.priorIntent)&&same(prep.intent.artifact,job.plan.artifact)&&
      prep.intent.catalogContractRevision===job.plan.catalogContractRevision&&prep.intent.policyRevision===job.query.priorIntent.policyRevision;
  }
  async function readPrep(tx:Read,job:WorkRow):Promise<PrepRow|undefined|null>{
    const ac=job.plan.acquisition;
    if(!ac)return null;
    const row=await tx.get<PrepRow>(prepKey(ac.planSha256));
    if(row===undefined)return undefined;
    if(!row||row.version!==1||Object.keys(row).sort().join(",")!=="completionExpiresAtMs,intent,intentSha256,receipt,state,version"||
      (row.state!=="reserved"&&row.state!=="submitted"&&row.state!=="pending-prepared"))return null;
    const intent=readVm2OffPrepareIntent(row.intent), digest=intent&&await vm2OffPrepareIntentSha256(intent);
    if(!intent||!digest||digest!==row.intentSha256||!matchesCandidate(job,{intent,digest})||
      row.completionExpiresAtMs!==intent.expiresAtMs+120_000)return null;
    const r=row.receipt;
    if(row.state==="pending-prepared"){
      if(!r||r.version!==1||r.status!=="pending-prepared"||r.operationId!==intent.operationId||r.intentSha256!==digest||
        !H64.test(r.candidateKey)||!H64.test(r.grantSha256))return null;
    }else if(r!==null)return null;
    return row;
  }
  async function prepObservationCurrent(tx:Read,job:WorkRow,p:Prep){
    if(preparation!==p||!matchesCandidate(job,p)||!await approved(tx,job))return null;
    const row=await readPrep(tx,job);
    return row&&same(row.intent,p.intent)&&row.intentSha256===p.digest&&live(job)?row:null;
  }
  async function readReservedOffPrepare(intent:Vm2OffPrepareIntent,digest:string):Promise<boolean>{
    const job=current,p=preparation;
    if(!job||!p||!same(p.intent,intent)||p.digest!==digest||Date.now()>=intent.expiresAtMs)return false;
    try{return await storage.transaction(async tx=>(await prepObservationCurrent(tx,job,p))?.state==="reserved"&&
      Date.now()>=intent.issuedAtMs&&Date.now()<intent.expiresAtMs);}catch{return false;}
  }

  const authorizeRelay:OffInstallRelayAuthorize=async(work,tx,step)=>{
    const job=current,e=effect;
    if(!job||!await approved(tx,job))return false;
    if(work.kind==="prepare-off-grant"||work.kind==="observe-prepare-off-grant"){
      const p=preparation;
      if(!p||effect)return false;
      const row=await prepObservationCurrent(tx,job,p);
      if(!row)return false;
      if(work.kind==="observe-prepare-off-grant"){
        return row.state==="submitted"&&Date.now()<row.completionExpiresAtMs&&
          same(work.payload.offPrepareStatus,{operationId:p.intent.operationId,intentSha256:p.digest});
      }
      if(!same(work.payload.offPrepare.intent,p.intent)||Date.now()>=p.intent.expiresAtMs)return false;
      if(step==="enqueue")return row.state==="reserved";
      if(step==="claim"){
        if(row.state!=="reserved")return false;
        await tx.put(prepKey(p.intent.acquisitionPlanSha256),{...row,state:"submitted"} satisfies PrepRow);
        if(!live(job)||Date.now()>=p.intent.expiresAtMs)throw Error("VM2 pending grant authorization ended during claim");
        return true;
      }
      return row.state==="submitted";
    }
    if(work.kind==="observe-release-pending-grant")return !e&&same(work.payload.releasePendingGrant,job.query)&&live(job);
    if(!e)return false;
    const a=await authority(tx,job,e);
    if(!a)return false;
    if(work.kind==="observe-install-off"){
      const q=work.payload.offInstallStatus;
      const f=await readFence(tx);
      return f?.state==="submitted"&&sameEffect(f,e)&&same(q,{operationId:e.intent.operationId,intentSha256:e.digest,
        candidateKey:e.intent.candidateKey,grantSha256:e.intent.grantSha256})&&await readClaimedNativeOffInstall(tx,a,e.intent,e.digest);
    }
    if(!same(work.payload.offInstall.intent,e.intent))return false;
    const f=await readFence(tx);
    if(!f||!sameEffect(f,e))return false;
    if(step==="enqueue")return f.state==="reserved"&&await readReservedNativeOffInstall(tx,a,e.intent,e.digest);
    if(step==="claim"){
      if(f.state!=="reserved"||!await claimNativeOffInstallDispatch(tx,a,e.intent,e.digest))return false;
      await tx.put(FENCE_KEY,{...f,state:"submitted"} satisfies Fence);
      return true;
    }
    return f.state==="submitted"&&await readClaimedNativeOffInstall(tx,a,e.intent,e.digest);
  };

  async function readReserved(intent:Vm2OffInstallIntent,digest:string):Promise<boolean>{
    const job=current,e=effect;
    if(!job||!e||e.digest!==digest||!same(e.intent,intent))return false;
    try{return await storage.transaction(async tx=>{
      const a=await authority(tx,job,e);
      const f=await readFence(tx);
      return !!a&&f?.state==="reserved"&&sameEffect(f,e)&&await readReservedNativeOffInstall(tx,a,intent,digest);
    });}catch{return false;}
  }

  async function identifyPriorPeer(tx:Read,plan:Pick<Plan,"priorIntentSha256"|"priorGeneration">){
    const policy=policyNow(),pending=policy&&await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
    if(!policy?.nativeProvider||!pending)return null;
    const a=await readNativeBrowserProviderAuthority(tx,policy,pending);
    const proof=await readBrowserOnlyLaunchProofCursor(tx,policy);
    const terminal=await tx.get<Record<string,unknown>>(
      browserOnlyAuthenticatedProofChallengeKey(pending.binding.registrationId));
    const cursor=await readVm2LaunchSlotCursorInTransaction(tx);
    if(!a||!proof||terminal?.state!=="bound-inactive"||terminal.connectionGeneration!==proof.connectionGeneration||
      terminal.attemptId!==proof.attemptId||terminal.browserEpoch!==proof.browserEpoch||
      proof.connectionGeneration!==plan.priorGeneration||
      proof.connectionGeneration!==a.connectionGeneration||proof.attemptId!==a.attemptId||proof.browserEpoch!==a.browserEpoch||
      proof.challengeExpiresAtMs>Date.now()||cursor.kind!=="observed"||cursor.state.phase!=="peer-ready"||
      cursor.state.intentSha256!==plan.priorIntentSha256||cursor.state.intentSha256!==a.bootIntentSha256||
      cursor.state.operationId!==a.bootOperationId)return null;
    const previous=await readVm2NativeBootWitnessInTransaction(tx,cursor.state.operationId,cursor.state.intentSha256);
    return previous&&previous.peerReady.connectionGeneration===a.connectionGeneration&&previous.peerReady.attemptId===a.attemptId&&
      previous.peerReady.browserEpoch===a.browserEpoch?{intent:previous.intent,proof}:null;
  }

  /** Read/record actual OFF only. Shared by the trusted installer and the
   * acquisition-only authority, before the root maintenance mask is placed.
   * Absence of a live socket is never the source of a physical OFF receipt. */
  async function ensureNativeOffPredecessor(priorIntentSha256:string,priorGeneration:number,signal:AbortSignal,
    quiescent:()=>boolean,canObserve:(tx:Read)=>Promise<boolean>):Promise<Vm2OffInstallIntent["priorIntent"]|null>{
    const current=()=>!signal.aborted&&quiescent();
    if(!H64.test(priorIntentSha256)||!Number.isSafeInteger(priorGeneration)||priorGeneration<=0||!current())return null;
    const prior={priorIntentSha256,priorGeneration};
    const before=await storage.transaction(async tx=>{
      if(!current()||!await canObserve(tx))return null;
      const ready=await readCurrentVm2NativeOffIntentInTransaction(tx,priorIntentSha256,priorGeneration);
      if(ready)return {ready};
      const peer=await identifyPriorPeer(tx,prior);
      return peer?{peer}:null;
    });
    if(!before||!current())return null;
    if(before.ready)return before.ready;
    const peer=before.peer;
    if(!peer||!peer.proof.attemptId||!peer.proof.browserEpoch)return null;
    const q={operationId:peer.intent.operationId,intentSha256:priorIntentSha256,connectionGeneration:priorGeneration};
    const result=await relay.inspectOff(q,signal,2);
    if(result?.kind!=="slot-off"||result.operationId!==q.operationId||result.intentSha256!==q.intentSha256||
      result.connectionGeneration!==q.connectionGeneration||!current())return null;
    const observed={version:1 as const,kind:"slot-off" as const,operationId:result.operationId,
      intentSha256:result.intentSha256,observedAtMs:result.observedAtMs,attemptId:peer.proof.attemptId,
      browserEpoch:peer.proof.browserEpoch,connectionGeneration:result.connectionGeneration,
      challengeExpiresAtMs:peer.proof.challengeExpiresAtMs};
    const recorded=await recordVm2NativeLaunchReceipt(storage,observed,{
      readAuthority:async()=>null,
      verifyReceipt:async(tx,intent,receipt)=>current()&&await canObserve(tx)&&same(intent,peer.intent)&&
        receipt.kind==="slot-off"&&receipt.operationId===observed.operationId&&receipt.intentSha256===observed.intentSha256&&
        receipt.connectionGeneration===observed.connectionGeneration&&receipt.observedAtMs===observed.observedAtMs&&
        receipt.attemptId===observed.attemptId&&receipt.browserEpoch===observed.browserEpoch&&
        receipt.challengeExpiresAtMs===observed.challengeExpiresAtMs&&same(await identifyPriorPeer(tx,prior),peer)&&current(),
    });
    return (recorded.kind==="recorded"||recorded.kind==="observed")&&recorded.state.phase==="slot-off"&&current()?peer.intent:null;
  }

  async function establishOffPredecessor(job:WorkRow):Promise<boolean>{
    return same(await ensureNativeOffPredecessor(job.query.priorIntentSha256,job.query.priorGeneration,job.signal,
      ()=>live(job),(tx)=>approved(tx,job)),job.query.priorIntent);
  }

  async function preparePendingExactlyOnce(job:WorkRow):Promise<PreparedGrant|null>{
    const ac=job.plan.acquisition;
    if(!ac||!live(job))return null;
    const existing=await storage.transaction(async tx=>await approved(tx,job)?readPrep(tx,job):null);
    if(existing===null)return null;
    if(existing?.state==="pending-prepared")return existing.receipt;
    if(existing?.state==="reserved")return null; // Prior predispatch uncertainty is never signed/queued again.
    let p:Prep;
    if(existing?.state==="submitted"){
      p={intent:existing.intent,digest:existing.intentSha256};preparation=p;
    }else{
      const issuedAtMs=Date.now(),expiresAtMs=Math.min(issuedAtMs+60_000,job.plan.expiresAtMs-360_000);
      if(expiresAtMs-issuedAtMs<15_000)return null;
      const intent=readVm2OffPrepareIntent({version:1,kind:"prepare-off-install-grant",operationId:crypto.randomUUID(),
        policyRevision:job.query.priorIntent.policyRevision,acquisitionOperationId:ac.plan.operationId,
        acquisitionPlanSha256:ac.planSha256,priorIntent:job.query.priorIntent,priorIntentSha256:job.query.priorIntentSha256,
        priorGeneration:job.query.priorGeneration,artifact:job.plan.artifact,catalogContractRevision:job.plan.catalogContractRevision,
        issuedAtMs,expiresAtMs});
      const digest=intent&&await vm2OffPrepareIntentSha256(intent);
      if(!intent||!digest)return null;
      p={intent,digest};preparation=p;
      const reserved=await storage.transaction(async tx=>{
        if(!await approved(tx,job)||!matchesCandidate(job,p)||Date.now()>=expiresAtMs||await readPrep(tx,job)!==undefined)return false;
        await tx.put(prepKey(ac.planSha256),{version:1,state:"reserved",intent,intentSha256:digest,
          completionExpiresAtMs:expiresAtMs+120_000,receipt:null} satisfies PrepRow);
        if(!live(job)||Date.now()>=expiresAtMs)throw Error("VM2 pending grant reservation expired");
        return true;
      });
      if(!reserved)return null;
      const signed=await signPrepare({intent,intentSha256:digest},job.signal);
      if(!signed||!live(job)||Date.now()>=expiresAtMs)return null;
      try{await relay.submitOffPrepare(intent,signed,job.signal);}
      catch(error){if(!(error instanceof Vm2LaunchRelayUncertain))throw error;}
    }
    // Never submit a second mutation. The immutable reserved/submitted cursor
    // restricts every status observation to the same prepared root operation.
    const cursor=await storage.transaction(tx=>prepObservationCurrent(tx,job,p));
    if(!cursor||cursor.state!=="submitted")return null;
    const end=Math.min(cursor.completionExpiresAtMs,job.plan.expiresAtMs);
    for(let reads=0;reads<20&&live(job)&&Date.now()<end;reads++){
      const receipt=await relay.inspectOffPrepare({operationId:p.intent.operationId,intentSha256:p.digest},end,job.signal);
      if(receipt?.status==="reconciliation-required")return null;
      if(receipt?.status==="pending-prepared"){
        const saved=await storage.transaction(async tx=>{
          const current=await prepObservationCurrent(tx,job,p);
          if(!current||current.state!=="submitted"||Date.now()>=end||receipt.operationId!==p.intent.operationId||
            receipt.intentSha256!==p.digest)return false;
          await tx.put(prepKey(p.intent.acquisitionPlanSha256),{...current,state:"pending-prepared",receipt} satisfies PrepRow);
          if(!live(job))throw Error("VM2 pending grant authority changed before receipt commit");
          return true;
        });
        return saved?receipt:null;
      }
      await wait(Math.max(0,Math.min(6500,end-Date.now())),job.signal);
    }
    return null;
  }

  async function reconcileClaim(job:WorkRow,attempt:Effect,accepted:boolean):Promise<Outcome>{
    const {intent,digest}=attempt;
    const selector={operationId:intent.operationId,intentSha256:digest,candidateKey:intent.candidateKey,grantSha256:intent.grantSha256};
    const exact=await storage.transaction(async tx=>{
      const f=await readFence(tx);
      const a=await authority(tx,job,attempt);
      if(!a||!f||!sameEffect(f,attempt))return null;
      if(f.state==="installed-off")return f;
      return f.state==="submitted"&&await readClaimedNativeOffInstall(tx,a,intent,digest)?f:null;
    });
    if(!exact)return "reconciliation-required";
    if(exact.state==="installed-off")return "installed-off";
    const end=Math.min(exact.completionExpiresAtMs,job.plan.expiresAtMs);
    for(let reads=0;reads<40&&live(job)&&Date.now()<end;reads++){
      const receipt=await relay.inspectOffInstall(selector,end,job.signal);
      if(receipt?.status==="reconciliation-required")return "reconciliation-required";
      if(receipt?.status==="installed-off"){
        const recorded=await storage.transaction(async tx=>{
          const f=await readFence(tx),a=await authority(tx,job,attempt);
          if(!a||!f||f.state!=="submitted"||!sameEffect(f,attempt)||
            !await recordNativeOffInstallResult(tx,a,intent,digest,receipt))return false;
          await tx.put(FENCE_KEY,{...f,state:"installed-off"} satisfies Fence);
          if(!live(job))throw Error("Off install terminal observation lost authority");
          return true;
        });
        return recorded?"installed-off":"reconciliation-required";
      }
      if(receipt?.status==="install-dispatched")accepted=true;
      await wait(Math.max(0,Math.min(accepted?6500:7500,end-Date.now())),job.signal);
    }
    return "reconciliation-required";
  }

  /** Exact lower 1-source claim read. A restart with a submitted fence reaches
   * reconciliation before any pending-grant, signer or install call. */
  async function run(source:NativeOffInstallApprovedSource,signal:AbortSignal,quiescent:()=>boolean):Promise<Outcome>{
    return runPlan(source,signal,quiescent,false);
  }
  async function reconcile(source:NativeOffInstallApprovedSource,signal:AbortSignal,quiescent:()=>boolean):Promise<Outcome>{
    return runPlan(source,signal,quiescent,true);
  }

  async function runPlan(source:NativeOffInstallApprovedSource,signal:AbortSignal,quiescent:()=>boolean,
    onlyRead:boolean):Promise<Outcome>{
    if(busy||!enabled()||signal.aborted||!quiescent())return "denied";
    busy=true;
    try{
      const initial=await storage.transaction(async tx=>{
        if(!enabled()||signal.aborted||!quiescent())return null;
        const plan=await source.readCurrent(tx);
        const now=Date.now(),policy=policyNow(),pending=policy&&await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
        if(!plan||!policy?.nativeProvider||!pending||!quiescent()||signal.aborted||
          !Number.isSafeInteger(plan.expiresAtMs)||plan.expiresAtMs<=now||plan.expiresAtMs>now+600_000||
          !H64.test(plan.catalogContractRevision)||!H64.test(plan.priorIntentSha256)||
          !readNativeApprovedArtifact(plan.artifact,plan.expectedBoot.binding.sourceCommit,plan.expectedBoot.binding.archiveSha256)||
          plan.expectedBoot.version!==2||plan.expectedBoot.enabled!==true)return null;
        const fence=await readFence(tx);
        const off=await readCurrentVm2NativeOffIntentInTransaction(tx,plan.priorIntentSha256,plan.priorGeneration);
        const prior=off??(!onlyRead&&(fence===undefined||fence?.state==="installed-off")? (await identifyPriorPeer(tx,plan))?.intent : null);
        if(!prior||prior.policyRevision!==policy.nativeProvider.revision)return null;
        const query={nonce:crypto.randomUUID(),priorIntent:prior,priorIntentSha256:plan.priorIntentSha256,priorGeneration:plan.priorGeneration};
        return {job:{source,plan,query,signal,quiescent} satisfies WorkRow,fence,needOff:!off};
      });
      if(!initial)return "denied";
      const {job,fence}=initial;
      current=job;
      if(fence===null)return "reconciliation-required";
      if(fence){
        const expected=job.plan;
        if(fence.intent.priorIntentSha256===job.query.priorIntentSha256&&
          fence.intent.priorGeneration===job.query.priorGeneration&&same(fence.intent.artifact,expected.artifact)){
          if(fence.state==="reserved")return "reconciliation-required";
          effect={intent:fence.intent,digest:fence.digest};
          return await reconcileClaim(job,effect,true);
        }
        if(fence.state!=="installed-off"||fence.intent.artifact.sourceCommit!==job.query.priorIntent.binding.sourceCommit||
          fence.intent.artifact.archiveSha256!==job.query.priorIntent.binding.archiveSha256)return "reconciliation-required";
      }
      if(onlyRead||initial.needOff&&!await establishOffPredecessor(job))return "denied";
      const preparedReceipt=job.plan.acquisition?await preparePendingExactlyOnce(job):null;
      if(job.plan.acquisition&&!preparedReceipt)return "reconciliation-required";
      preparation=undefined;
      const issuedAtMs=Date.now(),preflightDeadline=Math.min(issuedAtMs+55_000,job.plan.expiresAtMs);
      const prepared=await relay.inspectPreparedOffInstall(job.query,preflightDeadline,signal);
      if(!prepared||!live(job)||preparedReceipt&&
        (prepared.candidateKey!==preparedReceipt.candidateKey||prepared.grantSha256!==preparedReceipt.grantSha256))return "denied";
      const expiry=Math.min(Date.now()+60_000,prepared.grantExpiresAtMs,job.plan.expiresAtMs-240_000);
      const actualIssuedAt=Date.now(),prior=job.query.priorIntent;
      if(expiry-actualIssuedAt<15_000||actualIssuedAt<prior.expiresAtMs)return "denied";
      const intent=readVm2OffInstallIntent({version:1,kind:"install-off",operationId:crypto.randomUUID(),
        policyRevision:prior.policyRevision,priorIntent:prior,priorIntentSha256:job.query.priorIntentSha256,
        priorGeneration:job.query.priorGeneration,candidateKey:prepared.candidateKey,grantSha256:prepared.grantSha256,
        artifact:job.plan.artifact,issuedAtMs:actualIssuedAt,expiresAtMs:expiry});
      const digest=intent&&await vm2OffInstallIntentSha256(intent);
      if(!intent||!digest||!live(job))return "denied";
      const attempt={intent,digest};effect=attempt;
      const reserved=await storage.transaction(async tx=>{
        if(!await approved(tx,job))return false;
        const policy=policyNow(),pending=policy&&await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
        if(!policy||!pending||!live(job))return false;
        const terminal=await readCurrentVm2NativeOffIntentInTransaction(tx,job.query.priorIntentSha256,job.query.priorGeneration);
        if(!same(terminal,prior)||!same(await readFence(tx),fence))return false;
        const pinned=await recordNativeProviderPreinstallGrant(tx,policy,pending,{nonce:job.query.nonce,issuedAtMs,
          expiresAtMs:preflightDeadline,priorIntent:prior,priorIntentSha256:job.query.priorIntentSha256,
          expectedBoot:job.plan.expectedBoot,artifact:job.plan.artifact,
          catalogContractRevision:job.plan.catalogContractRevision},prepared,()=>live(job));
        if(!pinned)return false;
        const a=await authority(tx,job,attempt);
        if(!a||!await reserveNativeOffInstall(tx,a,intent,digest))
          throw Error("Off install prepin cannot be separated from its exact reservation");
        await tx.put(FENCE_KEY,{version:1,state:"reserved",intent,digest,completionExpiresAtMs:intent.expiresAtMs+240_000} satisfies Fence);
        if(!live(job))throw Error("Off install logical authority changed before fencing");
        return true;
      });
      if(!reserved)return "denied";
      const signed=await sign({intent,intentSha256:digest},signal);
      if(!signed||!SIGNATURE.test(signed)||!live(job)||Date.now()>=expiry)return "reconciliation-required";
      let accepted=false;
      try{accepted=(await relay.submitOffInstall(intent,signed,signal))?.status==="install-dispatched";}
      catch(error){if(!(error instanceof Vm2LaunchRelayUncertain))throw error;}
      // An ambiguous attempt may be observed only through the exact durable
      // submitted fence. No second mutation branch can be reached.
      return await reconcileClaim(job,attempt,accepted);
    }catch{return effect?"reconciliation-required":"denied";}
    finally{current=undefined;effect=undefined;preparation=undefined;busy=false;}
  }
  /** Used by browser authority in its existing transaction. A corrupt or
   * outstanding fence never admits an old/new process. Only the independently
   * finalized installed release and verified current placement/durable peer
   * may become startable again. */
  async function allowsNativeBoot(tx:Read,sourceCommit:string,archiveSha256:string,independentPlacement:boolean):Promise<boolean>{
    const f=await readFence(tx);
    return f===undefined||f?.state==="installed-off"&&independentPlacement&&
      f.intent.artifact.sourceCommit===sourceCommit&&f.intent.artifact.archiveSha256===archiveSha256;
  }
  async function allowsAcquisition(tx:Read,prior:Vm2OffInstallIntent["priorIntent"]):Promise<boolean>{
    const f=await readFence(tx);
    return f===undefined||f?.state==="installed-off"&&f.intent.artifact.sourceCommit===prior.binding.sourceCommit&&
      f.intent.artifact.archiveSha256===prior.binding.archiveSha256;
  }
  return Object.freeze({run,reconcile,readReserved,readReservedOffPrepare,authorizeRelay,allowsNativeBoot,allowsAcquisition,
    ensureNativeOffPredecessor,isActive:()=>busy});
}
