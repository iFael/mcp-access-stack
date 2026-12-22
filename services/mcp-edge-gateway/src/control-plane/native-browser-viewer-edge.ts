import { matchBrowserOnlyDesktopBinding, type BrowserOnlyDesktopWireRequest } from
  "../../../../packages/mcp-core/src/browser-only-desktop-input.js";
import { readBrowserOnlyInheritedGrant, type BrowserOnlyInheritedGrant } from
  "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import type { BrowserOnlyPhaseObservation } from
  "../../../../packages/mcp-core/src/browser-only-phase-ipc.js";
import { browserVm2TabRef } from "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyConnectorLane, BrowserOnlyOpenReceipt } from "./browser-only-connector.js";
import type { DesktopControlSnapshot } from "./browser-only-desktop-control.js";
import { consumeBrowserOnlyDesktopDispatchTicket, type BrowserOnlyDesktopDispatchTicket } from
  "./browser-only-desktop-route.js";
import type { BrowserOnlyDesktopScope } from "./browser-only-desktop-route.js";
import type { BrowserOnlyViewerSelection } from "./browser-only-viewer-consent.js";
import type { BrowserOnlyWatchReceipt } from "./browser-only-viewer-sessions.js";
import { createBrowserOnlyViewerWireResponse } from "./browser-only-viewer-wire-response.js";
import { BROWSER_ONLY_VIEWER_FRAME_BYTES, BROWSER_ONLY_VIEWER_WIRE_MAX_MS } from "./browser-only-viewer-wire-protocol.js";

type Tx = Pick<AccountStorage, "get">;
type Store = AccountStorage & {transaction<T>(work:(tx:AccountStorage)=>Promise<T>):Promise<T>};
type PhaseArgs = Parameters<BrowserOnlyConnectorLane["requestBrowserOnlyViewerPhase"]>;
type FrameArgs = Parameters<BrowserOnlyConnectorLane["requestBrowserOnlyViewerFrame"]>;
type LegacyTarget = NonNullable<Awaited<ReturnType<BrowserOnlyConnectorLane["readBrowserOnlyDesktopTarget"]>>>;

/** Sanitized member from the independently authenticated native peer and exact
 * owner-bound affinity, never parsed from a watch request or browser job args.
 * The relay owns transactional authority rechecking and the actual socket. */
export type NativeViewerObservedMember = LegacyTarget & Readonly<{
  viewerProfileId: string;
  memberRevision: number;
  current(): boolean;
}>;

export type NativeBrowserViewerEdgePorts = Readonly<{
  storage: Store;
  runAuthorityMutation<T>(work:()=>Promise<T>):Promise<T>;
  enabled():boolean;
  desktopEnabled():boolean;
  readMember(tx:Tx,scope?:BrowserOnlyDesktopScope):Promise<NativeViewerObservedMember|null>;
  /** Optional exact relay-attested renewal-in-progress, for a cookie-authenticated
   * read-only retry only. Never a substitute for readMember or phase. */
  readRetryMember?(tx:Tx,scope:BrowserOnlyDesktopScope):Promise<Readonly<{watch:BrowserOnlyWatchReceipt; retryAfterMs:number}>|null>;
  isSelected(scope:BrowserOnlyDesktopScope):boolean;
  selectAfterDesktopProof(snapshot:DesktopControlSnapshot):boolean;
  /** Start on exact current peer synchronously. All ACKs are correlated by the
   * owning transport; these functions must not recover on another socket. */
  observePhase(receipt:BrowserOnlyOpenReceipt,signal:AbortSignal):Promise<BrowserOnlyPhaseObservation|null>|null;
  capture(grant:BrowserOnlyInheritedGrant,requestId:string,signal:AbortSignal):Promise<Uint8Array<ArrayBuffer>|null>|null;
  cancelCapture(grantId:string):void;
  openDesktop(snapshot:DesktopControlSnapshot,desktopId:string,signal:AbortSignal,expiresAtMs:number):Promise<boolean>|null;
  retireDesktop(desktopId:string):void;
  sendDesktop(command:BrowserOnlyDesktopWireRequest,signal:AbortSignal,stillCurrent:()=>boolean):Promise<"applied"|"refused"|null>|null;
}>;

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const SHA=/^[a-f0-9]{64}$/u;
const unavailable=()=>new Response(null,{status:404,headers:{"cache-control":"no-store"}});
const positive=(v:number)=>Number.isSafeInteger(v)&&v>0;
const sameScope=(r:BrowserOnlyOpenReceipt,s:BrowserOnlyDesktopScope)=>r.runtimeId===s.runtimeId &&
  r.browserEpoch===s.browserEpoch && r.taskId===s.taskId &&
  (r.tabId===s.tabId || browserVm2TabRef(r.operationId)===s.tabId);
const selection=(r:BrowserOnlyOpenReceipt):BrowserOnlyViewerSelection=>Object.freeze({slotId:"auxiliary",
  ownerUserId:r.ownerUserId,registrationId:r.registrationId,runtimeId:r.runtimeId,browserEpoch:r.browserEpoch,
  taskId:r.taskId,tabId:r.tabId,slotRevision:r.slotRevision,selectionRevision:r.selectionRevision,
  connectionGeneration:r.connectionGeneration,attemptId:r.attemptId,leaseExpiresAtMs:r.leaseExpiresAtMs});
const matchesGrant=(r:BrowserOnlyOpenReceipt,g:BrowserOnlyInheritedGrant)=>Object.entries(selection(r))
  .every(([key,value])=>(g as unknown as Record<string,unknown>)[key]===value);
const sameMember=(a:NativeViewerObservedMember,b:NativeViewerObservedMember)=>a.memberRevision===b.memberRevision &&
  a.clientId===b.clientId && a.keyFingerprint===b.keyFingerprint && a.viewerProfileId===b.viewerProfileId &&
  a.authorityExpiresAtMs===b.authorityExpiresAtMs && JSON.stringify(a.receipt)===JSON.stringify(b.receipt);
function validJpeg(v:Uint8Array<ArrayBuffer>|null):v is Uint8Array<ArrayBuffer>{
  return v instanceof Uint8Array && v.byteLength>=4 && v.byteLength<=BROWSER_ONLY_VIEWER_FRAME_BYTES &&
    v[0]===255 && v[1]===216 && v.at(-2)===255 && v.at(-1)===217;
}

/** Adapter for the existing read-only Viewer and desktop PoP controller, not a
 * second viewer/rendering/input API. It is selected ONLY by the protected
 * native policy. Missing or stale transport/authority never uses legacy A/B. */
export function createNativeBrowserViewerEdge(ports:NativeBrowserViewerEdgePorts){
  let activeCapture:Readonly<{grantId:string;stop:AbortController}>|undefined;
  let desktop:Readonly<{snapshot:DesktopControlSnapshot;id:string;signal:AbortSignal;expiresAtMs:number;confirmed:boolean}>|undefined;

  const live=(m:NativeViewerObservedMember)=>ports.enabled() && m.current()===true &&
    m.receipt.leaseExpiresAtMs>Date.now() && m.authorityExpiresAtMs>Date.now();
  async function readMember(tx:Tx,scope?:BrowserOnlyDesktopScope){
    if(!ports.enabled())return null;
    const m=await ports.readMember(tx,scope);
    if(!m)return null;
    const r=m.receipt;
    return live(m) && UUID.test(r.operationId) && r.tabId===r.operationId && SHA.test(m.keyFingerprint) &&
      typeof r.originSha256==="string" && SHA.test(r.originSha256) &&
      r.siteId==="public-"+r.originSha256.slice(0,56) && positive(m.memberRevision) && positive(r.selectionRevision) &&
      positive(m.authorityExpiresAtMs) && positive(r.leaseExpiresAtMs) &&
      r.leaseExpiresAtMs<=m.authorityExpiresAtMs && m.slot.ownerUserId===r.ownerUserId &&
      /^[A-Za-z0-9_-]{1,128}$/u.test(m.viewerProfileId) && (!scope || sameScope(r,scope)) ? m : null;
  }
  const selected=(m:NativeViewerObservedMember)=>live(m)&&ports.isSelected(selection(m.receipt));
  function retireDesktop(id:string){
    if(desktop?.id!==id)return;
    desktop=undefined;
    ports.retireDesktop(id);
  }
  function desktopLive(d:NonNullable<typeof desktop>){
    return desktop===d && ports.enabled() && ports.desktopEnabled() && d.confirmed && !d.signal.aborted &&
      Date.now()<d.expiresAtMs && ports.isSelected(d.snapshot);
  }

  return Object.freeze({
    runAuthorityMutation:<T>(work:()=>Promise<T>)=>ports.runAuthorityMutation(work),
    async readBrowserOnlyViewerTarget(tx:Tx,scope:BrowserOnlyDesktopScope,expectedProfile:string){
      const m=await readMember(tx,scope);
      if(!m || !live(m) || m.viewerProfileId!==expectedProfile || scope.tabId!==browserVm2TabRef(m.receipt.operationId))return null;
      const r=m.receipt;
      return Object.freeze({watch:Object.freeze({ownerUserId:r.ownerUserId,registrationId:r.registrationId,
        runtimeId:r.runtimeId,browserEpoch:r.browserEpoch,taskId:r.taskId,tabId:scope.tabId,slotRevision:r.slotRevision,
        keyFingerprint:m.keyFingerprint,viewerProfileId:m.viewerProfileId,policyRevision:r.policyRevision}),selection:selection(r)});
    },
    async readBrowserOnlyViewerRetryTarget(tx:Tx,scope:BrowserOnlyDesktopScope,expectedProfile:string){
      if(!ports.enabled() || !ports.readRetryMember)return null;
      const retry=await ports.readRetryMember(tx,scope);
      const w=retry?.watch, ms=retry?.retryAfterMs;
      return w && typeof ms==="number" && Number.isSafeInteger(ms) && ms>0 && ms<=BROWSER_ONLY_VIEWER_WIRE_MAX_MS &&
        w.runtimeId===scope.runtimeId && w.browserEpoch===scope.browserEpoch && w.taskId===scope.taskId &&
        w.tabId===scope.tabId && w.viewerProfileId===expectedProfile && ports.enabled() ? retry:null;
    },
    isBrowserOnlyViewerScopeSelected(scope:BrowserOnlyDesktopScope){return ports.enabled() && ports.isSelected(scope);},
    async readBrowserOnlyDesktopTarget(tx:Tx,scope?:BrowserOnlyDesktopScope){
      if(!ports.desktopEnabled())return null;
      const m=await readMember(tx,scope);
      return m && live(m) && ports.desktopEnabled() && (!scope || scope.tabId===browserVm2TabRef(m.receipt.operationId))
        ? Object.freeze({receipt:m.receipt,keyFingerprint:m.keyFingerprint,slot:m.slot,clientId:m.clientId,
          authorityExpiresAtMs:m.authorityExpiresAtMs,nativeProvider:true as const}) : null;
    },
    commitBrowserOnlyViewerSelectionAfterDesktopProof(s:DesktopControlSnapshot){
      return ports.enabled() && ports.desktopEnabled() && s.nativeProvider===true &&
        ports.selectAfterDesktopProof(s);
    },
    async requestBrowserOnlyViewerPhase(scope:PhaseArgs[0],signal:PhaseArgs[1],readAccess:PhaseArgs[2]){
      if(signal.aborted)return null;
      const check=()=>ports.storage.transaction(async tx=>{
        const m=await readMember(tx,scope);
        return m && selected(m) && await readAccess(tx,m.receipt) && !signal.aborted && selected(m) ? m:null;
      });
      try{
        const started=await ports.runAuthorityMutation(async()=>{
          const m=await check();
          if(!m)return null;
          const ack=ports.observePhase(m.receipt,signal);
          return ack ?{m,ack}:null;
        });
        if(!started)return null;
        const observation=await started.ack;
        if(!observation)return null;
        const after=await ports.runAuthorityMutation(check);
        const phase=observation.current();
        if(!after || !sameMember(started.m,after) || !selected(after) || signal.aborted ||
            !phase || phase.profileId!==after.viewerProfileId || phase.tabId!==after.receipt.tabId ||
            phase.selectionRevision!==after.receipt.selectionRevision ||
            phase.expiresAtMs>after.receipt.leaseExpiresAtMs || phase.expiresAtMs<=Date.now()){
          observation.close();return null;
        }
        return observation;
      }catch{return null;}
    },
    async requestBrowserOnlyViewerFrame(scope:FrameArgs[0],authority:FrameArgs[1],
      source:FrameArgs[2],viewerSignal:FrameArgs[3],wire?:FrameArgs[4]){
      // This is only the browser-viewer stream. Native MCP screenshots keep
      // using the original native BrowserExecutor; no parallel artifact path.
      if(source || !wire || wire.consumeFirst || wire.phaseRevoked.aborted || viewerSignal.aborted)return unavailable();
      try{
        const actor=await authority.authenticate(), grant=readBrowserOnlyInheritedGrant(actor,Date.now());
        if(!actor || !grant || grant.tabId!==scope.tabId || grant.taskId!==scope.taskId ||
            grant.runtimeId!==scope.runtimeId || grant.browserEpoch!==scope.browserEpoch)return unavailable();
        const started=await ports.runAuthorityMutation(async()=>{
          if(activeCapture)return null;
          const member=await ports.storage.transaction(async tx=>{
            const m=await readMember(tx,scope);
            return m && matchesGrant(m.receipt,grant) && selected(m) &&
              await authority.checkGrant(tx,actor) && await wire.claimGrant(tx,actor) && !viewerSignal.aborted &&
              !wire.phaseRevoked.aborted && selected(m) ? m:null;
          });
          if(!member || !selected(member))return null;
          const stop=new AbortController(), state=Object.freeze({grantId:grant.grantId,stop});
          const deadline=Math.min(grant.expiresAtMs,grant.leaseExpiresAtMs,member.authorityExpiresAtMs,Date.now()+BROWSER_ONLY_VIEWER_WIRE_MAX_MS);
          const signal=AbortSignal.any([viewerSignal,wire.phaseRevoked,stop.signal]);
          if(signal.aborted || Date.now()>=deadline)return null;
          activeCapture=state;
          const end=()=>{
            if(activeCapture!==state)return;
            activeCapture=undefined; clearTimeout(timer); signal.removeEventListener("abort",end);
            stop.abort(); try{ports.cancelCapture(grant.grantId);}catch{}
          };
          const timer=setTimeout(end,Math.max(0,deadline-Date.now()));
          signal.addEventListener("abort",end,{once:true});
          if(signal.aborted){end();return null;}
          const current=()=>activeCapture===state && !signal.aborted && Date.now()<deadline && selected(member);
          const check=()=>ports.storage.transaction(async tx=>{
            const fresh=await readMember(tx,scope);
            return current() && !!fresh && sameMember(member,fresh) && selected(fresh) &&
              await authority.checkGrant(tx,actor) && (!wire.checkClaim || await wire.checkClaim(tx,actor)) && current();
          });
          const release=async(emit:(jpeg:Uint8Array<ArrayBuffer>)=>boolean)=>{
            const pending=await ports.runAuthorityMutation(async()=>{
              if(!current() || !await check() || !current())return null;
              const reply=ports.capture(grant,crypto.randomUUID(),signal);
              return reply?{reply}:null;
            });
            if(!pending)return false;
            let canceled:()=>void=()=>{};
            const revoked=new Promise<null>(resolve=>{
              canceled=()=>resolve(null);signal.addEventListener("abort",canceled,{once:true});
              if(signal.aborted)canceled();
            });
            let jpeg:Uint8Array<ArrayBuffer>|null;
            try{jpeg=await Promise.race([pending.reply,revoked]);}finally{signal.removeEventListener("abort",canceled);}
            if(!validJpeg(jpeg))return false;
            return ports.runAuthorityMutation(async()=>{
              if(!current() || !await check() || !current())return false;
              return emit(jpeg)===true;
            });
          };
          return {signal,deadline,end,release};
        });
        return started ? createBrowserOnlyViewerWireResponse({signal:started.signal,deadline:started.deadline,
          stop:started.end,releaseFirst:started.release,...(wire.continuous===true?{releaseNext:started.release}:{})}) : unavailable();
      }catch{return unavailable();}
    },
    beginAuthorizedNativeDesktopControl(s:DesktopControlSnapshot,id:string,signal:AbortSignal,expiresAtMs:number){
      if(desktop || s.nativeProvider!==true || !UUID.test(id) || signal.aborted ||
        !ports.enabled() || !ports.desktopEnabled() || !ports.isSelected(s) || !positive(expiresAtMs) ||
        expiresAtMs<=Date.now() || expiresAtMs>Math.min(s.leaseExpiresAtMs,s.expiresAtMs))return null;
      const pending=Object.freeze({snapshot:s,id,signal,expiresAtMs,confirmed:false});
      desktop=pending;
      const retire=()=>retireDesktop(id);
      signal.addEventListener("abort",retire,{once:true});
      const ack=ports.openDesktop(s,id,signal,expiresAtMs);
      if(!ack){retire();return null;}
      return ack.then(ok=>{
        if(ok!==true || desktop!==pending || signal.aborted || !ports.isSelected(s) || Date.now()>=expiresAtMs){
          retire();return false;
        }
        desktop=Object.freeze({...pending,confirmed:true});
        return true;
      },()=>{retire();return false;});
    },
    retireAuthorizedNativeDesktopControl:retireDesktop,
    sendAuthorizedBrowserOnlyDesktopInput(command:BrowserOnlyDesktopWireRequest,signal:AbortSignal,ticket:BrowserOnlyDesktopDispatchTicket){
      // Consume the in-process ticket even on refusal. A receipt or watch cookie
      // cannot construct this capability, nor can an old desktop ID replay it.
      if(!consumeBrowserOnlyDesktopDispatchTicket(ticket,command))return null;
      const d=desktop;
      if(!d || d.id!==command.desktopId || !desktopLive(d) || signal.aborted || !command.event.frameDigest ||
          command.expiresAtMs>d.expiresAtMs || !matchBrowserOnlyDesktopBinding(command.binding,{
            ...d.snapshot,policyRevision:d.snapshot.sitePolicyRevision,
          }))return null;
      return ports.sendDesktop(command,signal,()=>desktopLive(d)&&!signal.aborted);
    },
  });
}
