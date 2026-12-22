/** Cloud opt-in policy for the existing PersonalBrowserBridge and native extension.
 * No public tool directly creates a lease. Host egress independently validates DNS and peers. */
export function cloudPublicOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host) ||
        /(?:^|\.)(?:local|localhost|internal|home|lan|invalid|test|example)$/u.test(host)) return null;
    return url.origin;
  } catch { return null; }
}
export function parseCloudNativeTabId(value: unknown): number | null {
  if (typeof value !== "string" || !/^personal:\d{1,12}$/u.test(value)) return null;
  const id=Number(value.slice(9));
  return Number.isSafeInteger(id) && id>=0 && String(id)===value.slice(9) ? id : null;
}
export const CLOUD_NATIVE_OPERATIONS = [
  "open", "tabs", "selectTab", "navigate", "snapshot", "click", "hover", "drag", "scroll",
  "fill", "formInput", "type", "press", "sequence", "frameFill", "frameSequence", "frameClick",
  "navigatePath", "wait", "extract", "frameExtract", "profilePage", "domIndex", "screenshot", "viewport",
  "dialog", "console", "networkList", "networkInspect", "goBack", "goForward", "closeTab", "finishTask",
] as const;
export const CLOUD_NATIVE_TAB_LIMIT = 20;
export const CLOUD_DNR_TYPES = ["main_frame","sub_frame","stylesheet","script","image","font","object",
  "xmlhttprequest","ping","csp_report","media","websocket","webtransport","webbundle","other"] as const;
export function cloudTabRules(tabId: number, origin: string, band: number, publicSubresources = false) {
  if (!Number.isSafeInteger(tabId) || tabId < 0 || !Number.isSafeInteger(band) || band<0 || band>=20 ||
      cloudPublicOrigin(origin) !== origin) return null;
  const escaped = origin.slice("https://".length).replaceAll(".", "\\.");
  // Existing native action policy governs intent and confirmation. Preserve cookies,
  // authentication headers, and legitimate forms in the isolated browser profile.
  // This is an exact destination boundary, not HTTP-semantic read-only.
  const condition = { tabIds: [tabId], regexFilter: "^(https|wss)://" + escaped + "/[^#]*$",
    isUrlFilterCaseSensitive: true,
    resourceTypes: ["main_frame","sub_frame","stylesheet","script","image","font","object","xmlhttprequest","media",
      "websocket","ping","csp_report","other"] };
  const exact = { id: 8000 + band, priority: 2, action: { type: "allow" }, condition };
  if (!publicSubresources) return [exact];
  // No external main/subframe/navigation, object, WebSocket or unspecified
  // resource authority. The isolated host proxy must independently resolve
  // and pin each destination to globally routable HTTPS before connecting.
  return [exact,{id:8100+band,priority:2,action:{type:"allow"},condition:{
    tabIds:[tabId],regexFilter:"^https://",isUrlFilterCaseSensitive:true,
    initiatorDomains:[new URL(origin).hostname],
    resourceTypes:["stylesheet","script","image","font","xmlhttprequest","media"],
  }}];
}
export const CLOUD_NATIVE_RULESET = "cloud_public_only";
export function cloudNativeRules(port: number, extensionId: string): string {
  if (!Number.isSafeInteger(port) || port<1024 || port>65535 || !/^[a-p]{32}$/u.test(extensionId))
    throw Error("Invalid protected cloud extension endpoint");
  return JSON.stringify([
    { id: 1, priority: 1, action: { type: "block" },
      condition: { regexFilter: "^(https?|wss?)://", resourceTypes: CLOUD_DNR_TYPES } },
    // This is only the isolated native extension's loopback WS. The bridge
    // separately pins HTTP upgrade Origin/Host/path and exact ephemeral token.
    { id: 2, priority: 3, action: { type: "allow" }, condition: {
      regexFilter: "^ws://127\\.0\\.0\\.1:" + port + "/[?]token=[A-Za-z0-9_-]{43}$",
      initiatorDomains: [extensionId], resourceTypes: ["websocket"],
    } },
  ]) + "\n";
}

/** Same native extension operations; this source is only an opt-in provider fence. */
export const CLOUD_NATIVE_WORKER_SOURCE = String.raw`
const cloudMembers = new Map();
const cloudPending = new Map();
const cloudRenewalIds = new Map();
const cloudRetiredDnr = new Map();
let cloudPrepare;
let cloudTail = Promise.resolve();
function cloudQueue(fn) {
  const result = cloudTail.then(fn, fn);
  cloudTail = result.catch(() => {});
  return result;
}
function cloudCanonical(value) {
  if (Array.isArray(value)) return value.map(cloudCanonical).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k=>[k, cloudCanonical(value[k])]));
  return value;
}
function cloudSame(a,b) {
  return JSON.stringify(cloudCanonical(a)) === JSON.stringify(cloudCanonical(b));
}
function cloudLive(tabId) {
  const member = cloudMembers.get(tabId);
  return member && member.expiresAtMs > Date.now() && socket?.readyState === WebSocket.OPEN ? member : undefined;
}
async function cloudReadback() {
  const dnr = chrome.declarativeNetRequest;
  const enabled = await dnr.getEnabledRulesets();
  if (!cloudSame(enabled, ["cloud_public_only"])) throw Error("Cloud deny ruleset unavailable");
  const actual = await dnr.getSessionRules();
  const expected = [...cloudMembers.values()].flatMap(member=>member.rules);
  if (!cloudSame(actual, expected)) throw Error("Cloud rules readback mismatch");
}
async function prepareCloudNative() {
  if (!CLOUD_MODE) return;
  if (!cloudPrepare) cloudPrepare = cloudQueue(async()=> {
    const dnr = chrome.declarativeNetRequest;
    const rules = await dnr.getSessionRules();
    // On MV3 restart, old session rules aren't new authorization.
    await dnr.updateSessionRules({ removeRuleIds: rules.map(r=>r.id), addRules: [] });
    await cloudReadback();
    const stale = Object.values(await readOwnedTabs());
    for (const metadata of stale) {
      const id = chromeTabIdFrom(metadata.tabId);
      await chrome.tabs.remove(id).catch(()=>{});
      await removeOwnedTab(id);
    }
  });
  return cloudPrepare;
}
function cloudAsk(type, fields, signal) {
  return new Promise((resolve,reject)=>{
    if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) { reject(Error("Cloud authority unavailable")); return; }
    const id = crypto.randomUUID();
    const fail = () => finish(Error("Cloud authority timed out"));
    const timer = setTimeout(fail, 7000);
    const finish = (error, value) => {
      clearTimeout(timer); signal?.removeEventListener("abort", fail);
      cloudPending.delete(id);
      error ? reject(error) : resolve(value);
    };
    cloudPending.set(id, finish);
    signal?.addEventListener("abort", fail,{once:true});
    try { send({type, id, ...fields}); } catch (error) { finish(error); }
  });
}
async function cloudRelease(tabId, notify = true) {
  if (!CLOUD_MODE) return;
  const member = cloudMembers.get(tabId);
  if (!member) return;
  cloudMembers.delete(tabId);
  clearTimeout(member.timer);
  let proved=false;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: member.rules.map(r=>r.id), addRules: [] });
    await cloudReadback();
    cloudRetiredDnr.set(member.grantId,tabId);
    if(cloudRetiredDnr.size>256)cloudRetiredDnr.delete(cloudRetiredDnr.keys().next().value);
    proved=true;
  } catch (error) {
    // A partial rule update must not leave a reachable cloud profile.
    socket?.close(1008,"cloud DNR retirement inconclusive");
    throw error;
  } finally {
    if (proved && notify && socket?.readyState === WebSocket.OPEN) {
      const retired = await cloudAsk("cloud-retire",{tabId,grantId:member.grantId});
      if (retired?.approved !== true) { socket?.close(1008,"cloud egress retirement not confirmed"); throw Error("Cloud egress retirement not confirmed"); }
    }
  }
}
async function cloudRevoke(message) {
  if(!CLOUD_MODE || Object.keys(message).length!==4 || typeof message.id!=="string" ||
      !Number.isSafeInteger(message.tabId) || typeof message.grantId!=="string")return;
  await cloudQueue(async()=>{
    const member=cloudMembers.get(message.tabId);
    let approved=false;
    try {
      if(member?.grantId===message.grantId){
        await cloudRelease(message.tabId,false);
        await chrome.tabs.remove(message.tabId).catch(()=>{});
      }
      // Exact post-readback receipt; a prior native close can race the host.
      // Never acknowledge a missing or different member as if it had retired.
      if(cloudRetiredDnr.get(message.grantId)===message.tabId &&
          cloudMembers.get(message.tabId)?.grantId!==message.grantId){
        await cloudReadback();approved=true;
      }
      send({type:"cloud-revoke-result",id:message.id,tabId:message.tabId,grantId:message.grantId,approved});
    }catch{socket?.close(1008,"cloud member retirement readback failed");}
  });
}
async function cloudRetireAll() {
  if (!CLOUD_MODE) return;
  for (const finish of cloudPending.values()) finish(Error("Cloud authority disconnected"));
  for (const [id] of cloudMembers) {
    await cloudRelease(id,false).catch(()=>{});
    await chrome.tabs.remove(id).catch(()=>{});
  }
}
function armCloudMember(tabId,member) {
  return setTimeout(()=>void cloudQueue(async()=>{
    // A queued timer from the prior absolute expiry cannot retire a new revision.
    if(cloudMembers.get(tabId)!==member)return;
    await cloudRelease(tabId);
    await chrome.tabs.remove(tabId).catch(()=>{});
  }).catch(()=>socket?.close(1008,"cloud grant retirement failed")),Math.max(0,member.expiresAtMs-Date.now()));
}
async function cloudRenew(message) {
  const reply=approved=>send({type:"cloud-renew-result",id:message.id,tabId:message.tabId,
    grantId:message.grantId,taskId:message.taskId,origin:message.origin,memberRevision:message.memberRevision,
    previousExpiresAtMs:message.previousExpiresAtMs,expiresAtMs:message.expiresAtMs,approved});
  for(const [id,until] of cloudRenewalIds)if(until<=Date.now())cloudRenewalIds.delete(id);
  if(!CLOUD_MODE || Object.keys(message).length!==9 || typeof message.id!=="string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(message.id) ||
      !Number.isSafeInteger(message.tabId) || message.tabId<0 || cloudRenewalIds.has(message.id) ||
      cloudRenewalIds.size>=4096) {reply(false);return;}
  cloudRenewalIds.set(message.id,Date.now()+120000);
  await cloudQueue(async()=>{
    const member=cloudLive(message.tabId);
    const current=()=>!!member && cloudLive(message.tabId)===member;
    if(!current() || message.grantId!==member.grantId || message.taskId!==member.taskId ||
      message.origin!==member.origin || !Number.isSafeInteger(message.memberRevision) ||
      message.memberRevision!==member.memberRevision+1 || message.previousExpiresAtMs!==member.expiresAtMs ||
      !Number.isSafeInteger(message.expiresAtMs) || message.expiresAtMs<=member.expiresAtMs ||
      message.expiresAtMs-Date.now()>60_000) {reply(false);return;}
    try{
      const tab=await chrome.tabs.get(message.tabId);
      const metadata=(await readOwnedTabs())[String(message.tabId)];
      if(!metadata || metadata.ownership!=="mcp" || metadata.taskId!==member.taskId ||
          metadata.mcpGroupId!==tab.groupId || cloudPublicOrigin(tab.url)!==member.origin ||
          (tab.pendingUrl && cloudPublicOrigin(tab.pendingUrl)!==member.origin) || !current()) {reply(false);return;}
      await cloudReadback();
      if(!current()){reply(false);return;}
      const renewed={...member,memberRevision:message.memberRevision,expiresAtMs:message.expiresAtMs};
      clearTimeout(member.timer);
      cloudMembers.set(message.tabId,renewed);
      renewed.timer=armCloudMember(message.tabId,renewed);
      // Rule list is byte-for-byte unchanged: this extends only the exact live
      // native ref after trusted host reauthorization, not a new site or tab.
      if(cloudLive(message.tabId)!==renewed)throw Error("Cloud member renewal expired at commit");
      reply(true);
    }catch{
      socket?.close(1008,"cloud member renewal readback inconclusive");
    }
  });
}
async function cloudAuthorize(tabId, taskId, targetUrl, requestId, signal) {
  if (!CLOUD_MODE) return;
  await cloudQueue(async () => {
    if (signal?.aborted) throw Error("Cloud browser opening cancelled");
    const origin = cloudPublicOrigin(targetUrl);
    if (!origin || BLOCKED_PRIVATE_ORIGINS.has(origin) || cloudMembers.has(tabId) || cloudMembers.size >= 20)
      throw coded("NAVIGATION_BLOCKED","Cloud browser requires a new exact public HTTPS tab grant.");
    await cloudReadback();
    const admission = await cloudAsk("cloud-admit",{requestId,tabId,taskId,origin},signal);
    if (!admission?.approved || typeof admission.grantId !== "string" || admission.memberRevision!==1 ||
        !Number.isSafeInteger(admission.expiresAtMs) || admission.expiresAtMs <= Date.now())
      throw coded("NAVIGATION_BLOCKED","Cloud network authority denied this tab.");
    const used = new Set([...cloudMembers.values()].map(x=>x.band));
    const band = Array.from({length:20},(_,i)=>i).find(i=>!used.has(i));
    const rules = cloudTabRules(tabId,origin,band,CLOUD_SUBRESOURCE_DNR);
    if (!rules) throw Error("Cloud per-tab DNR rule invalid");
    const member = { origin, taskId, band, rules, grantId: admission.grantId, memberRevision:1, expiresAtMs: admission.expiresAtMs };
    cloudMembers.set(tabId,member);
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [], addRules: rules });
      await cloudReadback();
      if (signal?.aborted || !cloudLive(tabId)) throw Error("Cloud grant expired during rule installation");
      member.timer = armCloudMember(tabId,member);
    } catch(error) {
      await cloudRelease(tabId).catch(()=>{});
      throw error;
    }
  });
}
function cloudRequire(tabId, targetUrl) {
  if (!CLOUD_MODE) return;
  const member = cloudLive(tabId);
  if (!member || (targetUrl !== undefined && cloudPublicOrigin(targetUrl) !== member.origin)) {
    throw coded("NAVIGATION_BLOCKED","Cloud tab has no current grant for this origin. Open the new public HTTPS site in its own MCP tab.");
  }
}
`;

/** Bounded JPEG dimensions, used only after the frame wire decoder checks
 * canonical base64, SOI/EOI and the existing 384-KiB cap. */
export function cloudViewerJpegSize(bytes: Uint8Array): {width:number;height:number} | null {
  if (bytes.length<13 || bytes[0]!==255 || bytes[1]!==216) return null;
  let i=2;
  while(i<bytes.length-3) {
    if(bytes[i++]!==255)return null;
    while(bytes[i]===255)i++;
    const marker=bytes[i++];
    if(marker===undefined || marker===217 || marker===218 || marker===0)return null;
    if(marker>=208&&marker<=215 || marker===1)continue;
    if(i+2>bytes.length)return null;
    const len=(bytes[i]!<<8)|bytes[i+1]!;
    if(len<2 || i+len>bytes.length)return null;
    if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) {
      if(len<8)return null;
      const height=(bytes[i+3]!<<8)|bytes[i+4]!,width=(bytes[i+5]!<<8)|bytes[i+6]!;
      return width>0&&height>0&&width<=16384&&height<=16384?{width,height}:null;
    }
    i+=len;
  }
  return null;
}

/** Unique nonsecret JPEG comment, preventing reuse of identical pixels from a
 * different document. Does not alter compressed image data or reveal URL/doc ID. */
export async function stampCloudViewerJpeg(base64: string): Promise<{data:string;digest:string}|null> {
  try {
    if(typeof base64!=="string" || base64.length>524288)return null;
    const image=Uint8Array.from(atob(base64),char=>char.charCodeAt(0));
    if(image.length<4 || image[0]!==255 || image[1]!==216 || image.at(-2)!==255 || image.at(-1)!==217)return null;
    const nonce=new TextEncoder().encode(crypto.randomUUID());
    if(nonce.length!==36 || image.length+40>393216)return null;
    // COM length includes its two length bytes, not the marker.
    const stamped=new Uint8Array(image.length+40);
    stamped.set([255,216,255,254,0,38]);stamped.set(nonce,6);stamped.set(image.subarray(2),42);
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",stamped)),n=>n.toString(16).padStart(2,"0")).join("");
    let binary="";
    for(let i=0;i<stamped.length;i+=8192)binary+=String.fromCharCode(...stamped.subarray(i,i+8192));
    return {data:btoa(binary),digest};
  }catch{return null;}
}
