import {
  createBrowserOnlyPhaseRelay,createBrowserOnlyPhaseWireChannel,readBrowserOnlyFrameWire,
  decodeBrowserOnlyJpeg,encodeBrowserOnlyFrameWire,MAX_BROWSER_ONLY_FRAME_WIRE_BYTES,MAX_BROWSER_ONLY_JPEG_BYTES,
} from "@vs-code-gpt/shared";
import {parseBrowserOnlyDesktopBinding,parseBrowserOnlyDesktopWire,matchBrowserOnlyDesktopBinding,
  type BrowserOnlyDesktopInputBinding,type BrowserOnlyDesktopWireResult} from "@vs-code-gpt/shared/browser-only-desktop-input";
import type {createNativeCloudViewerAdapter,NativeCloudDesktopAuthority} from "../browser/native-cloud-viewer-adapter.js";

type Adapter=ReturnType<typeof createNativeCloudViewerAdapter>;
type Open=Readonly<{desktopId:string;binding:BrowserOnlyDesktopInputBinding;expiresAtMs:number}>;
export type NativeCloudViewerPeerPorts=Readonly<{
  adapter:Adapter;lifetime:AbortSignal;current():boolean;
  /** Exact already authenticated peer, bounded write; no new socket/URL. */
  send(raw:string):boolean;
  /** Called solely for the authenticated Edge post-PoP open; independently
   * rechecks the protected native selection and current control authority. */
  desktopOpenAuthority(input:Open):NativeCloudDesktopAuthority|null;
}>;

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** Mount inside the sole native B provider peer. Existing frame/phase/desktop
 * wire is retained; no caller may construct a second browser connection. */
export function createNativeCloudViewerPeer(ports:NativeCloudViewerPeerPorts) {
  const a=ports.adapter;
  let closed=false,acting=false;
  type Frame=Extract<NonNullable<ReturnType<typeof readBrowserOnlyFrameWire>>,{type:"frame"}>;
  type View={grant:Frame["grant"];identity:string;abort:AbortController;timer:ReturnType<typeof setTimeout>;seen:Set<string>;busy:boolean};
  let active:View|undefined;
  let desktop:Readonly<{open:Open;authority:NativeCloudDesktopAuthority;abort:AbortController;timer:ReturnType<typeof setTimeout>}>|undefined;
  const grants=new Set<string>(),desktops=new Set<string>();
  function live(){try{return !closed&&!ports.lifetime.aborted&&ports.current()===true;}catch{return false;}}
  function send(raw:string){try{
    if(live()&&Buffer.byteLength(raw)<=MAX_BROWSER_ONLY_FRAME_WIRE_BYTES&&ports.send(raw)===true)return true;
  }catch{/* uncertain transport */}close();return false;}
  const channel=createBrowserOnlyPhaseWireChannel(live,send);
  let stopPhase:(()=>void)|null=null;
  function retireView(view:View,notify:boolean){
    if(active!==view)return;
    active=undefined;clearTimeout(view.timer);view.abort.abort();
    if(notify)send(encodeBrowserOnlyFrameWire({type:"ended",version:1,grantId:view.grant.grantId}));
  }
  function retireDesktop(id:string){
    if(!desktop||desktop.open.desktopId!==id)return;
    const prior=desktop;desktop=undefined;clearTimeout(prior.timer);
    prior.abort.abort();a.retireDesktop(id);
  }
  function close(){
    if(closed)return;
    closed=true;ports.lifetime.removeEventListener("abort",close);stopPhase?.();
    if(active)retireView(active,false);if(desktop)retireDesktop(desktop.open.desktopId);
    a.closeDesktop();
  }
  if(!live())return null;
  stopPhase=createBrowserOnlyPhaseRelay(channel.link,ports.lifetime,(scope,signal)=>a.observePhase(scope,signal));
  if(!stopPhase)return null;
  ports.lifetime.addEventListener("abort",close,{once:true});
  if(!live()){close();return null;}
  function startFrame(frame:Frame,raw:string){
    const {grant,requestId}=frame;
    let view=active;
    if(!view){
      if(grants.has(grant.grantId)||grants.size>=128)return;
      grants.add(grant.grantId);
      const state:View={grant,identity:JSON.stringify(grant),abort:new AbortController(),
        timer:setTimeout(()=>retireView(state,true),Math.max(0,grant.expiresAtMs-Date.now())),seen:new Set(),busy:false};
      state.timer.unref();active=state;view=state;
    }
    if(view.identity!==JSON.stringify(grant)||view.busy||view.seen.has(requestId)||view.seen.size>=512)return;
    view.seen.add(requestId);view.busy=true;
    const chosen=view;
    const current=()=>active===chosen&&!chosen.abort.signal.aborted&&live()&&Date.now()<grant.expiresAtMs;
    void (async()=>{
      if(!current()){retireView(chosen,true);return;}
      const bytes=await a.readFrame(raw,AbortSignal.any([ports.lifetime,chosen.abort.signal]));
      if(!current()){retireView(chosen,true);return;}
      const encoded=bytes&&bytes.byteLength<=MAX_BROWSER_ONLY_JPEG_BYTES?Buffer.from(bytes).toString("base64"):undefined;
      const jpeg=decodeBrowserOnlyJpeg(encoded)?encoded:undefined;
      if(!current()||!send(encodeBrowserOnlyFrameWire({type:"reply",version:1,requestId,grantId:grant.grantId,...(jpeg?{jpeg}:{})})))
        retireView(chosen,true);
    })().catch(()=>retireView(chosen,true)).finally(()=>{chosen.busy=false;});
  }
  function startDesktop(input:Open){
    const {desktopId,binding,expiresAtMs}=input;
    if(desktop||desktops.has(desktopId)||desktops.size>=256||expiresAtMs<=Date.now()||
      expiresAtMs>binding.leaseExpiresAtMs)return false;
    desktops.add(desktopId);
    const authority=ports.desktopOpenAuthority(input);
    if(!authority||authority.lifetime.aborted||authority.current()!==true)return false;
    const abort=new AbortController();
    // Stable authority identity belongs to composition; per-input timeout
    // cannot become the standing desktop permission.
    if(!a.openDesktop(binding,desktopId,expiresAtMs,authority))return false;
    const timer=setTimeout(()=>retireDesktop(desktopId),Math.max(0,expiresAtMs-Date.now()));
    timer.unref();desktop={open:input,authority,abort,timer};
    authority.lifetime.addEventListener("abort",()=>retireDesktop(desktopId),{once:true,signal:abort.signal});
    if(!live()||authority.lifetime.aborted||authority.current()!==true){retireDesktop(desktopId);return false;}
    return true;
  }
  function receive(raw:string):boolean {
    if(channel.receive(raw))return true;
    if(typeof raw!=="string"||raw.length>4096||Buffer.byteLength(raw)>4096)return false;
    let value:Record<string,unknown>;
    try{value=JSON.parse(raw);if(!value||typeof value!=="object"||Array.isArray(value)||JSON.stringify(value)!==raw)return false;}catch{return false;}
    if(!["frame","cancel","desktop-input","native-desktop-control-open","native-desktop-control-retire"].includes(String(value.type)))return false;
    if(!live())return true;
    if(value.type==="native-desktop-control-open"){
      const binding=parseBrowserOnlyDesktopBinding(value.binding);
      if(Object.keys(value).length!==4||!binding||typeof value.desktopId!=="string"||!UUID.test(value.desktopId)||
        typeof value.expiresAtMs!=="number"||!Number.isSafeInteger(value.expiresAtMs))return true;
      let approved=false;
      try{approved=startDesktop({desktopId:value.desktopId,binding,expiresAtMs:value.expiresAtMs});}
      catch{retireDesktop(value.desktopId);}
      if(!send(JSON.stringify({type:"native-desktop-control-open-result",desktopId:value.desktopId,approved})))close();
      return true;
    }
    if(value.type==="native-desktop-control-retire"){
      if(Object.keys(value).length===2&&typeof value.desktopId==="string"&&UUID.test(value.desktopId))retireDesktop(value.desktopId);
      return true;
    }
    if(value.type==="desktop-input"){
      const command=parseBrowserOnlyDesktopWire(raw);
      const selected=desktop;
      if(command?.type!=="desktop-input"||!selected||acting||command.desktopId!==selected.open.desktopId||
        !matchBrowserOnlyDesktopBinding(command.binding,selected.open.binding))return true;
      const current=()=>desktop===selected&&live()&&!selected.abort.signal.aborted&&!selected.authority.lifetime.aborted&&
        selected.authority.current()===true&&Date.now()<command.expiresAtMs&&command.expiresAtMs<=selected.open.expiresAtMs;
      if(!current()){retireDesktop(selected.open.desktopId);return true;}
      acting=true;
      const signal=AbortSignal.any([ports.lifetime,selected.abort.signal,selected.authority.lifetime,
        AbortSignal.timeout(Math.max(1,command.expiresAtMs-Date.now()))]);
      void a.desktopInput(raw,signal).then(status=>{
        if(!current()||signal.aborted||status==="uncertain"){retireDesktop(selected.open.desktopId);return;}
        const reply:BrowserOnlyDesktopWireResult={type:"desktop-input-result",version:1,requestId:command.requestId,
          desktopId:command.desktopId,sequence:command.sequence,status};
        if(!send(JSON.stringify(reply))||status==="refused")retireDesktop(selected.open.desktopId);
      }).catch(()=>retireDesktop(selected.open.desktopId)).finally(()=>{acting=false;});
      return true;
    }
    const wire=readBrowserOnlyFrameWire(raw);
    if(wire?.type==="frame")startFrame(wire,raw);
    else if(wire?.type==="cancel"&&active?.grant.grantId===wire.grantId)retireView(active,false);
    return true;
  }
  return Object.freeze({receive,close});
}
