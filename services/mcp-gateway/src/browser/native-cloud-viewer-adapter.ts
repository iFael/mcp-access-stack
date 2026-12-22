import { readBrowserOnlyFrameWire, type BrowserOnlyInheritedGrant, type BrowserOnlyPhaseRequest, type BrowserOnlyPhaseObservation } from "@vs-code-gpt/shared";
import { createBrowserOnlyDesktopInputSequence, matchBrowserOnlyDesktopBinding, parseBrowserOnlyDesktopWire,
  type BrowserOnlyDesktopWireRequest, type BrowserOnlyDesktopInputBinding } from "@vs-code-gpt/shared/browser-only-desktop-input";
import type { PersonalBrowserBridge, NativeCloudViewerSelection } from "../companion/personal-browser-bridge.js";

/** Authenticated native provider anchor, created only from the protected
 * current B bootstrap, not from watch URL/query/token or caller tool args. */
export type NativeCloudViewerAnchor=Readonly<{
  ownerUserId:string;ownerScope:string;registrationId:string;runtimeId:string;browserEpoch:string;
  attemptId:string;connectionGeneration:number;slotRevision:number;sessionId:string;policyRevision:number;
  leaseExpiresAtMs:number;viewerProfileId:string;keyFingerprint:string;
}>;
export type NativeCloudDesktopAuthority=Readonly<{lifetime:AbortSignal;current():boolean}>;
type Ports=Readonly<{
  anchor:NativeCloudViewerAnchor; lifetime:AbortSignal; current():boolean;
  /** Only the last exact supervisor-confirmed authenticated renewal; never a provisional expiry. */
  currentLease():Readonly<{leaseRevision:number;leaseExpiresAtMs:number}>|null;
  frameAllowed(grant:BrowserOnlyInheritedGrant):boolean;
  desktopAllowed(command:BrowserOnlyDesktopWireRequest):boolean;
  /** Separate existing PoP control lifetime, never watch authentication or an RPC timeout. */
  desktopAuthority(command:BrowserOnlyDesktopWireRequest):NativeCloudDesktopAuthority|null;
}>;
type Bridge=Pick<PersonalBrowserBridge,"isCloudReady"|"readCloudViewerSelection"|"captureCloudViewerJpeg"|"createCloudDesktopControl">;

/** Reuses existing B frame grant/desktop PoP wire; the same Native BrowserBridge
 * owns the only tab. A watch grant never enters desktopAllowed/control dispatch. */
export function createNativeCloudViewerAdapter(bridge:Bridge,ports:Ports) {
  const a=ports.anchor;
  type Control=NonNullable<ReturnType<Bridge["createCloudDesktopControl"]>>;
  type Desktop=Readonly<{id:string;selection:NativeCloudViewerSelection;sequence:ReturnType<typeof createBrowserOnlyDesktopInputSequence>;
    authority:NativeCloudDesktopAuthority;control:Control;retire:()=>void;expiresAtMs:number}>;
  let desktop:Desktop|undefined;
  const seenDesktopIds=new Set<string>();
  let lastLease:Readonly<{leaseRevision:number;leaseExpiresAtMs:number}>|undefined;
  const liveLease=()=>{
    if(ports.lifetime.aborted || ports.current()!==true || !bridge.isCloudReady())return null;
    const lease=ports.currentLease();
    if(!lease || !Number.isSafeInteger(lease.leaseRevision) || lease.leaseRevision<1 ||
      !Number.isSafeInteger(lease.leaseExpiresAtMs) || lease.leaseExpiresAtMs<=Date.now() ||
      (lastLease && (lease.leaseRevision<lastLease.leaseRevision ||
        (lease.leaseRevision===lastLease.leaseRevision && lease.leaseExpiresAtMs!==lastLease.leaseExpiresAtMs) ||
        (lease.leaseRevision>lastLease.leaseRevision && lease.leaseExpiresAtMs<=lastLease.leaseExpiresAtMs))))return null;
    lastLease=Object.freeze({...lease});return lastLease;
  };
  const live=()=>liveLease()!==null;
  function resolve(taskId:string,selector:{nativeTabId:string}|{viewerTabId:string}) {
    const lease=liveLease();if(!lease)return null;
    const selected=bridge.readCloudViewerSelection({ownerScope:a.ownerScope,taskId,...selector});
    return selected && selected.ownerScope===a.ownerScope && selected.taskId===taskId &&
      selected.expiresAtMs<=lease.leaseExpiresAtMs && selected.expiresAtMs>Date.now() && !selected.ended.aborted && live()?selected:null;
  }
  function sameBase(value:{ownerUserId:string;registrationId:string;runtimeId:string;browserEpoch:string;attemptId:string;
    connectionGeneration:number;slotRevision:number}) {
    return value.ownerUserId===a.ownerUserId && value.registrationId===a.registrationId && value.runtimeId===a.runtimeId &&
      value.browserEpoch===a.browserEpoch && value.attemptId===a.attemptId && value.connectionGeneration===a.connectionGeneration &&
      value.slotRevision===a.slotRevision;
  }
  function binding(selection:NativeCloudViewerSelection):BrowserOnlyDesktopInputBinding {
    return {ownerUserId:a.ownerUserId,registrationId:a.registrationId,runtimeId:a.runtimeId,browserEpoch:a.browserEpoch,
      operationId:selection.viewerTabId,attemptId:a.attemptId,sessionId:a.sessionId,taskId:selection.taskId,
      slotRevision:a.slotRevision,connectionGeneration:a.connectionGeneration,policyRevision:a.policyRevision,
      siteId:"public-"+selection.originSha256.slice(0,56),originSha256:selection.originSha256,
      tabId:selection.viewerTabId,selectionRevision:selection.selectionRevision,leaseExpiresAtMs:selection.expiresAtMs};
  }
  const closeDesktop=()=>{const current=desktop;desktop=undefined;current?.sequence.close();current?.control.close();current?.retire();};
  ports.lifetime.addEventListener("abort",closeDesktop,{once:true});
  return Object.freeze({
    /** Publish this only on the current authenticated B provider peer.
     * Edge independently checks exact native task/tab affinity before issuing viewer URL. */
    readReceipt(taskId:string,nativeTabId:string) {
      try {
        const selection=resolve(taskId,{nativeTabId});
        if(!selection)return null;
        return Object.freeze({...binding(selection),memberRevision:selection.memberRevision,viewerProfileId:a.viewerProfileId,keyFingerprint:a.keyFingerprint});
      }catch{return null;}
    },
    async observePhase(scope:BrowserOnlyPhaseRequest,signal:AbortSignal):Promise<BrowserOnlyPhaseObservation|null> {
      const selected=resolve(scope.binding.taskId,{viewerTabId:scope.tabId});
      if(!selected||!sameBase(scope.binding)||scope.selectionRevision!==selected.selectionRevision)return null;
      const exact=binding(selected);
      if(Object.entries(scope.binding).some(([k,v])=>exact[k as keyof typeof exact]!==v) ||
          Object.keys(scope.binding).length!==12)return null;
      const startedAt=Date.now(),expiresAtMs=Math.min(startedAt+2500,selected.expiresAtMs);
      const end=new AbortController();
      const ended=AbortSignal.any([end.signal,selected.ended,ports.lifetime,signal,AbortSignal.timeout(Math.max(1,expiresAtMs-startedAt))]);
      const current=()=>!ended.aborted && Date.now()<expiresAtMs && resolve(selected.taskId,{viewerTabId:selected.viewerTabId})===selected;
      // Actual native screenshot path verifies current top+subframe document
      // and credential surfaces before and after capture. Discard bytes here;
      // phase observation never publishes pixels or creates a viewer grant.
      try {
        const bytes=await bridge.captureCloudViewerJpeg(selected,ended,current);
        if(!bytes||!current()){end.abort();return null;}
        return Object.freeze({ended,current:()=>current()?{phase:"view-only-safe" as const,profileId:a.viewerProfileId,
          tabId:scope.tabId,selectionRevision:selected.selectionRevision,expiresAtMs}:null,close:()=>end.abort()});
      }catch{end.abort();return null;}
    },
    openDesktop(input:BrowserOnlyDesktopInputBinding,desktopId:string,expiresAtMs:number,authority:NativeCloudDesktopAuthority):boolean {
      try {
        const selected=resolve(input.taskId,{viewerTabId:input.tabId});
        if(desktop || !selected||!matchBrowserOnlyDesktopBinding(input,binding(selected)) ||
          !Number.isSafeInteger(expiresAtMs)||expiresAtMs<=Date.now()||expiresAtMs>selected.expiresAtMs||
          authority.lifetime.aborted||authority.current()!==true||seenDesktopIds.has(desktopId)||seenDesktopIds.size>=256)return false;
        seenDesktopIds.add(desktopId);
        const lifetime=AbortSignal.any([ports.lifetime,authority.lifetime,selected.ended,
          AbortSignal.timeout(Math.max(1,expiresAtMs-Date.now()))]);
        const current=()=>!lifetime.aborted&&authority.current()===true&&live()&&Date.now()<expiresAtMs&&
          resolve(selected.taskId,{viewerTabId:selected.viewerTabId})===selected;
        const control=bridge.createCloudDesktopControl(selected,lifetime,current);
        if(!control)return false;
        const retire=()=>lifetime.removeEventListener("abort",closeDesktop);
        desktop={id:desktopId,selection:selected,sequence:createBrowserOnlyDesktopInputSequence(),authority,control,retire,expiresAtMs};
        lifetime.addEventListener("abort",closeDesktop,{once:true});
        if(!current()){closeDesktop();return false;}
        return true;
      }catch{closeDesktop();return false;}
    },
    retireDesktop(desktopId:string){if(desktop?.id===desktopId)closeDesktop();},
    async readFrame(raw:string,signal:AbortSignal):Promise<Uint8Array<ArrayBuffer>|null> {
      try {
        const wire=readBrowserOnlyFrameWire(raw);
        if(wire?.type!=="frame"||signal.aborted||!sameBase(wire.grant)||wire.grant.slotId!=="auxiliary")return null;
        const grant=wire.grant;
        const selection=resolve(grant.taskId,{viewerTabId:grant.tabId});
        if(!selection || grant.selectionRevision!==selection.selectionRevision || grant.leaseExpiresAtMs!==selection.expiresAtMs ||
            grant.expiresAtMs>selection.expiresAtMs)return null;
        const current=()=>!signal.aborted && Date.now()<grant.expiresAtMs && live() &&
          ports.frameAllowed(grant)===true && resolve(grant.taskId,{viewerTabId:grant.tabId})===selection;
        if(!current())return null;
        const bytes=await bridge.captureCloudViewerJpeg(selection,AbortSignal.any([ports.lifetime,signal]),current);
        return current()?bytes:null;
      } catch {return null;}
    },
    async desktopInput(raw:string,signal:AbortSignal):Promise<"applied"|"refused"|"uncertain"> {
      let started=false;
      try {
        const command=parseBrowserOnlyDesktopWire(raw);
        if(command?.type!=="desktop-input"||signal.aborted||!sameBase(command.binding))return "refused";
        const selected=resolve(command.binding.taskId,{viewerTabId:command.binding.tabId});
        if(!selected||!matchBrowserOnlyDesktopBinding(command.binding,binding(selected)))return "refused";
        const allowed=()=>!signal.aborted && live() && Date.now()<command.expiresAtMs &&
          ports.desktopAllowed(command)===true && resolve(selected.taskId,{viewerTabId:selected.viewerTabId})===selected;
        if(!allowed() || !command.event.frameDigest)return "refused";
        const authority=ports.desktopAuthority(command);
        if(!authority || authority.lifetime.aborted || authority.current()!==true)return "refused";
        if(!desktop || desktop.id!==command.desktopId || desktop.selection!==selected ||
          desktop.authority.lifetime!==authority.lifetime || command.expiresAtMs>desktop.expiresAtMs)return "refused";
        const controlState=desktop;
        if(!controlState.sequence.begin(command.sequence)){closeDesktop();return "refused";}
        const currentControl=()=>desktop===controlState && !authority.lifetime.aborted && authority.current()===true && allowed();
        if(!currentControl()){closeDesktop();return "refused";}
        started=true;
        const outcome=await controlState.control.dispatch(command.event,signal,command.expiresAtMs);
        const finish=currentControl()?outcome:"uncertain";
        if(!controlState.sequence.finish(command.sequence,finish))closeDesktop();
        return finish;
      } catch {closeDesktop();return started?"uncertain":"refused";}
    },
    closeDesktop,
  });
}
