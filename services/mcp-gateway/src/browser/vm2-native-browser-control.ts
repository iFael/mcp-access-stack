import { createHash, randomUUID } from "node:crypto";
import { matchBrowserOnlyDesktopBinding, type BrowserOnlyDesktopInputBinding } from "@vs-code-gpt/shared/browser-only-desktop-input";
import type { BrowserOnlyAttachmentReceipt } from "../edge/browser-only-bootstrap.js";
import { createNativeCloudViewerPeer } from "../edge/native-cloud-viewer-peer.js";
import type { NativeCloudMemberRenewal, PersonalBrowserBridge } from "../companion/personal-browser-bridge.js";
import { createNativeCloudViewerAdapter, type NativeCloudDesktopAuthority } from "./native-cloud-viewer-adapter.js";
import type { ProtectedNativeBrowser } from "./vm2-native-browser-bootstrap.js";

export type NativeMember = NonNullable<ReturnType<PersonalBrowserBridge["readCloudMemberObservation"]>>;
type Viewer = NonNullable<ReturnType<ReturnType<typeof createNativeCloudViewerAdapter>["readReceipt"]>>;
export type NativeMemberObservation = Readonly<{ member: NativeMember; viewer: Viewer | null }>;
export type NativeMemberCommand =
  | Readonly<{ type: "native-member-renew-request"; authorizationId: string; member: NativeMember & Readonly<{previousExpiresAtMs:number}> }>
  | Readonly<{ type: "native-member-retire"; authorizationId: string; member: NativeMember }>;
export type NativeViewerTransport = Readonly<{ receive(raw: string): boolean; close(): void }>;
type Lease = Readonly<{ leaseRevision:number; leaseExpiresAtMs:number }>;
type MemberEntry = { member:NativeMember; session:string; standing:AbortController; ended:AbortSignal };
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SESSION=/^[\x21-\x7e]{1,256}$/u;
const MAX_MEMBERS=20;

function same(a:NativeMember,b:NativeMember) {
  return a.taskId===b.taskId && a.nativeTabId===b.nativeTabId && a.grantId===b.grantId && a.origin===b.origin &&
    a.memberRevision===b.memberRevision && a.expiresAtMs===b.expiresAtMs;
}
function row(raw:unknown):Record<string,unknown>|null {
  return raw && typeof raw==="object" && !Array.isArray(raw) ? raw as Record<string,unknown> : null;
}

/** Source of the observation is the actual native tab, not a URL or tab ID
 * claimed by Chrome content, the request, or the public SDK result alone. */
function observedTab(request:string,response:string) {
  try {
    const a=row(JSON.parse(request)), b=row(JSON.parse(response));
    const call=row(a?.params), args=row(call?.arguments), result=row(b?.result), tab=row(row(result?.structuredContent)?.tab);
    if(!a||!b||a.id!==b.id||a.method!=="tools/call"||
        (call?.name!=="browser_open"&&call?.name!=="browser_navigate")||typeof args?.url!=="string"||
        typeof tab?.taskId!=="string"||typeof tab.tabId!=="string"||result?.isError===true) return null;
    if(call.name==="browser_navigate"&&args.tabId!==tab.tabId) return null;
    const url=new URL(args.url);
    if(url.protocol!=="https:"||url.username||url.password||url.port) return null;
    return { origin:url.origin, taskId:tab.taskId, nativeTabId:tab.tabId };
  } catch { return null; }
}

/** This object lives only inside the one installed provider. The peer checks
 * exact authenticated wire/lease/envelope first; the bridge checks actual
 * native membership and verifies Chrome DNR before acknowledging a mutation. */
export function createProtectedNativeBrowserControl(input:Readonly<{
  receipt:BrowserOnlyAttachmentReceipt; viewerPolicyRevision:number;
  provider:()=>ProtectedNativeBrowser|null; current:()=>boolean; lifetime:AbortSignal;
}>) {
  const ownerScope="user:"+input.receipt.ownerUserId;
  const byGrant=new Map<string,MemberEntry>();
  const completedRetirements=new Map<string,NativeMember>();
  const renewing=new Set<string>();
  const trustedRenewals=new WeakSet<NativeCloudMemberRenewal>();
  let selectedSession:{raw:string;id:string}|undefined;
  let viewer: NativeViewerTransport|null = null;
  let viewerAdapter: ReturnType<typeof createNativeCloudViewerAdapter>|undefined;
  let output: ((raw:string)=>boolean)|undefined;
  let desktop: Readonly<{id:string;binding:BrowserOnlyDesktopInputBinding;authority:NativeCloudDesktopAuthority;end:AbortController}>|undefined;

  function currentLease():Lease|null {
    return !input.lifetime.aborted && input.current() ? input.provider()?.currentLease() ?? null : null;
  }
  const live=()=>currentLease()!==null;
  function close(){
    try{viewer?.close();}finally{
      viewer=null;viewerAdapter?.closeDesktop();desktop?.end.abort();desktop=undefined;output=undefined;
      for(const entry of byGrant.values())entry.standing.abort();
      byGrant.clear();completedRetirements.clear();
    }
  }
  input.lifetime.addEventListener("abort",close,{once:true});

  function setupViewer(bridge:PersonalBrowserBridge, lease:Lease, rawSession:string){
    if(!selectedSession)selectedSession={raw:rawSession,id:randomUUID()};
    if(selectedSession.raw!==rawSession)return null;
    if(viewerAdapter)return viewerAdapter;
    const session=selectedSession;
    const core=input.receipt;
    const profile=createHash("sha256").update(JSON.stringify(["mcp-vm2-profile-slot-v1",core.ownerUserId,"auxiliary"])).digest("hex");
    const ownerBridge={
      isCloudReady:()=>bridge.isCloudReady(),
      readCloudViewerSelection(query:Parameters<PersonalBrowserBridge["readCloudViewerSelection"]>[0]){
        const s=bridge.readCloudViewerSelection(query);
        const entry=s&&byGrant.get(s.viewerTabId);
        return s && entry?.session===session.raw && !entry.standing.signal.aborted &&
          entry.member.taskId===s.taskId && entry.member.nativeTabId===s.nativeTabId &&
          entry.member.memberRevision===s.memberRevision && entry.member.expiresAtMs===s.expiresAtMs ? s : null;
      },
      captureCloudViewerJpeg:bridge.captureCloudViewerJpeg.bind(bridge),
      createCloudDesktopControl:bridge.createCloudDesktopControl.bind(bridge),
    };
    const desktopAuthority=(command:{desktopId:string;binding:BrowserOnlyDesktopInputBinding})=>
      desktop?.id===command.desktopId && matchBrowserOnlyDesktopBinding(command.binding,desktop.binding) &&
      desktop.authority.current() ? desktop.authority : null;
    viewerAdapter=createNativeCloudViewerAdapter(ownerBridge,{
      anchor:{ownerUserId:core.ownerUserId,ownerScope,registrationId:core.registrationId,runtimeId:core.runtimeId,
        browserEpoch:core.browserEpoch,attemptId:core.attemptId,connectionGeneration:core.connectionGeneration,
        slotRevision:core.slotRevision,sessionId:session.id,policyRevision:input.viewerPolicyRevision,viewerProfileId:profile,
        keyFingerprint:core.keyFingerprint,leaseExpiresAtMs:lease.leaseExpiresAtMs},
      lifetime:input.lifetime,current:live,currentLease,
      frameAllowed(grant){
        const candidate=byGrant.get(grant.tabId);
        return !!candidate && candidate.session===session.raw && candidate.member.taskId===grant.taskId &&
          !candidate.standing.signal.aborted && Date.now()<grant.expiresAtMs &&
          candidate.member.expiresAtMs===grant.leaseExpiresAtMs && live();
      },
      desktopAllowed:command=>desktopAuthority(command)!==null,
      desktopAuthority,
    });
    return viewerAdapter;
  }

  function project(entry:MemberEntry):NativeMemberObservation|null {
    const lease=currentLease(),bridge=input.provider()?.bridge;
    if(!lease||!bridge||entry.standing.signal.aborted||Date.now()>=entry.member.expiresAtMs||
        entry.member.expiresAtMs>lease.leaseExpiresAtMs)return null;
    const adapter=setupViewer(bridge,lease,entry.session);
    const viewerReceipt=adapter?.readReceipt(entry.member.taskId,entry.member.nativeTabId)??null;
    return Object.freeze({member:entry.member,viewer:viewerReceipt});
  }

  function observe(request:string,response:string,rawSession:string):NativeMemberObservation|null{
    if(!SESSION.test(rawSession)||!live())return null;
    const target=observedTab(request,response),bridge=input.provider()?.bridge;
    if(!target||!bridge)return null;
    const member=bridge.readCloudMemberObservation({ownerScope,taskId:target.taskId,nativeTabId:target.nativeTabId});
    const selection=bridge.readCloudViewerSelection({ownerScope,taskId:target.taskId,nativeTabId:target.nativeTabId});
    if(!member||!selection||member.origin!==target.origin||member.grantId!==selection.viewerTabId||
        member.memberRevision!==selection.memberRevision||member.expiresAtMs!==selection.expiresAtMs)return null;
    for(const [id,prior] of byGrant){
      // A previous grant for this exact tab may have positively retired on navigation.
      // A stale selection from another authenticated MCP session cannot be claimed.
      if(prior.member.nativeTabId===member.nativeTabId && prior.session!==rawSession) return null;
      if(prior.ended.aborted&&id!==member.grantId){byGrant.delete(id);prior.standing.abort();}
    }
    const prior=byGrant.get(member.grantId);
    if(prior)return same(prior.member,member)&&prior.session===rawSession?project(prior):null;
    if(byGrant.size>=MAX_MEMBERS || member.memberRevision!==1)return null;
    const entry={member,session:rawSession,standing:new AbortController(),ended:selection.ended};
    byGrant.set(member.grantId,entry);
    const result=project(entry);
    if(!result){byGrant.delete(member.grantId);entry.standing.abort();}
    return result;
  }

  function openViewer(send:(raw:string)=>boolean):NativeViewerTransport {
    output=send;
    return Object.freeze({receive(raw:string){
      if(!live()||!viewerAdapter||!output)return false;
      viewer??=createNativeCloudViewerPeer({
        adapter:viewerAdapter,lifetime:input.lifetime,current:live,send:output,
        desktopOpenAuthority({desktopId,binding,expiresAtMs}){
          const entry=byGrant.get(binding.tabId),bridge=input.provider()?.bridge;
          if(!entry||!bridge||!selectedSession||entry.session!==selectedSession.raw||!UUID.test(desktopId)||
              entry.standing.signal.aborted||binding.taskId!==entry.member.taskId||
              expiresAtMs>entry.member.expiresAtMs||expiresAtMs<=Date.now())return null;
          const exact=viewerAdapter?.readReceipt(entry.member.taskId,entry.member.nativeTabId);
          const selection=bridge.readCloudViewerSelection({ownerScope,taskId:entry.member.taskId,nativeTabId:entry.member.nativeTabId});
          if(!exact||!selection||!matchBrowserOnlyDesktopBinding(binding,exact))return null;
          desktop?.end.abort();
          const end=new AbortController(),lifetime=AbortSignal.any([input.lifetime,end.signal,selection.ended,
            entry.standing.signal,AbortSignal.timeout(Math.max(1,expiresAtMs-Date.now()))]);
          const authority=Object.freeze({lifetime,current:()=>!lifetime.aborted&&Date.now()<expiresAtMs&&live()&&
            desktop?.id===desktopId&&byGrant.get(entry.member.grantId)===entry&&
            bridge.readCloudViewerSelection({ownerScope,taskId:entry.member.taskId,nativeTabId:entry.member.nativeTabId})===selection});
          desktop=Object.freeze({id:desktopId,binding,authority,end});
          return authority;
        },
      });
      return viewer?.receive(raw)===true;
    },close});
  }

  async function command(command:NativeMemberCommand, signal:AbortSignal):
    Promise<Readonly<{viewer:Viewer|null}>|null> {
    const next=command.member,bridge=input.provider()?.bridge,lease=currentLease();
    if(!bridge||!lease||signal.aborted||next.expiresAtMs<=Date.now()||next.expiresAtMs>lease.leaseExpiresAtMs||
        !UUID.test(command.authorizationId)||renewing.has(next.grantId))return null;
    const prior=byGrant.get(next.grantId);
    if(command.type==="native-member-retire"){
      const known=completedRetirements.get(next.grantId);
      if(!prior)return known&&same(known,next)?{viewer:null}:null;
      if(!same(prior.member,next))return null;
      renewing.add(next.grantId);
      try {
        const ok=await bridge.retireCloudMemberAuthority(Object.freeze({...next,ownerScope,authorizationId:command.authorizationId,
          signal,isCurrent:()=>live()&&!signal.aborted&&byGrant.get(next.grantId)===prior}));
        if(!ok||signal.aborted||!live())return null;
        byGrant.delete(next.grantId);prior.standing.abort();
        if(completedRetirements.size>=128)completedRetirements.delete(completedRetirements.keys().next().value!);
        completedRetirements.set(next.grantId,prior.member);
        return {viewer:null};
      } finally {renewing.delete(next.grantId);}
    }
    const {previousExpiresAtMs,...member}=command.member;
    if(!prior||prior.ended.aborted||prior.standing.signal.aborted||!same(prior.member,{...member,
      memberRevision:member.memberRevision-1,expiresAtMs:previousExpiresAtMs})||previousExpiresAtMs<=Date.now()||
      member.expiresAtMs<=previousExpiresAtMs)return null;
    renewing.add(next.grantId);
    let settled=false;
    const nextStanding=new AbortController();
    const standing=AbortSignal.any([input.lifetime,nextStanding.signal]);
    const witness=Object.freeze({...member,previousExpiresAtMs,authorizationId:command.authorizationId,ownerScope,signal:standing,
      isCurrent:()=>!standing.aborted&&live()&&(settled
        ? byGrant.get(member.grantId)?.standing===nextStanding
        : !signal.aborted&&byGrant.get(member.grantId)===prior)});
    try {
      trustedRenewals.add(witness);
      if(!await bridge.renewCloudMember(witness)||signal.aborted||!live()||byGrant.get(member.grantId)!==prior)return null;
      const verified=bridge.readCloudMemberObservation({ownerScope,taskId:member.taskId,nativeTabId:member.nativeTabId});
      const selection=bridge.readCloudViewerSelection({ownerScope,taskId:member.taskId,nativeTabId:member.nativeTabId});
      if(!verified||!same(verified,member)||!selection||selection.viewerTabId!==member.grantId||
          selection.memberRevision!==member.memberRevision||selection.expiresAtMs!==member.expiresAtMs)return null;
      const current={member:verified,session:prior.session,standing:nextStanding,ended:selection.ended};
      byGrant.set(member.grantId,current);settled=true;
      prior.standing.abort();
      const projectReceipt=project(current);
      if(!projectReceipt){byGrant.delete(member.grantId);nextStanding.abort();return null;}
      return {viewer:projectReceipt.viewer};
    } finally{
      trustedRenewals.delete(witness);
      renewing.delete(next.grantId);
      if(!settled)nextStanding.abort();
    }
  }
  return Object.freeze({observe,command,openViewer,verifyMemberRenewal:(proof:NativeCloudMemberRenewal)=>trustedRenewals.has(proof)});
}
