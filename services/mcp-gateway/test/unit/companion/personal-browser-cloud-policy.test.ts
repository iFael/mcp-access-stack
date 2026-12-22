import assert from "node:assert/strict";
import vm from "node:vm";
import { it } from "@jest/globals";
import { cloudPublicOrigin, parseCloudNativeTabId, cloudTabRules, cloudNativeRules, CLOUD_NATIVE_OPERATIONS, CLOUD_NATIVE_WORKER_SOURCE } from "../../../src/companion/personal-browser-cloud-policy.js";
it("isolates public origins with per-tab native rules, preserves sessions, and validates aliases",()=>{
assert.equal(cloudPublicOrigin("https://example.com/wiki"), "https://example.com");
for(const bad of ["http://example.com","https://localhost","https://127.0.0.1","https://169.254.169.254","https://[::1]","https://a.internal","https://name:pass@example.com","https://example.com:444","chrome://settings","file:///etc/passwd"]) assert.equal(cloudPublicOrigin(bad),null,bad);
const a=cloudTabRules(11,"https://example.com",0),b=cloudTabRules(12,"https://example.org",1);
assert.ok(a&&b); const [aRule]=a,[bRule]=b; assert.ok(aRule&&bRule);
assert.deepEqual(aRule.condition.tabIds,[11]); assert.deepEqual(bRule.condition.tabIds,[12]);
assert.equal("requestMethods" in aRule.condition,false); assert.ok(aRule.condition.resourceTypes.includes("websocket"));
assert.equal(new RegExp(aRule.condition.regexFilter).test("https://example.com/x"),true);
for(const bad of ["https://example.com.evil/x","https://example.org/x","https://example.com:44/x"])assert.equal(new RegExp(aRule.condition.regexFilter).test(bad),false);
assert.equal(a.length,1); assert.equal(aRule.action.type,"allow");
assert.equal(parseCloudNativeTabId("personal:123"),123);
assert.equal(parseCloudNativeTabId("personal:0"),0);
assert.equal(parseCloudNativeTabId("personal:001"),null);
assert.equal(parseCloudNativeTabId("personal:bad"),null);
assert.equal(parseCloudNativeTabId("personal:\\d"),null);
assert.ok(cloudTabRules(29,"https://example.com",19));
assert.equal(cloudTabRules(30,"https://example.com",20),null);
assert.equal(CLOUD_NATIVE_OPERATIONS.includes("evaluate" as never),false);
assert.equal(CLOUD_NATIVE_OPERATIONS.includes("click"),true);
assert.ok(CLOUD_NATIVE_OPERATIONS.includes("fill"));
const staticRules=JSON.parse(cloudNativeRules(3361,"a".repeat(32)));
assert.equal(staticRules[0].action.type,"block");
assert.deepEqual(staticRules[1].condition.initiatorDomains,["a".repeat(32)]);
const wsRule=new RegExp(staticRules[1].condition.regexFilter);
assert.equal(wsRule.test("ws://127.0.0.1:3361/?token="+"x".repeat(43)),true);
assert.equal(wsRule.test("ws://127.0.0.1:3362/?token="+"x".repeat(43)),false);
assert.equal(wsRule.test("ws://127.0.0.1:3361/other?token="+"x".repeat(43)),false);
assert.throws(()=>cloudNativeRules(0,"a".repeat(32)));
});

it("keeps separate native member rules and retires only the selected origin",async()=>{
const events:string[]=[];
let rules:any[]=[];
const scope:any={CLOUD_MODE:true,CLOUD_SUBRESOURCE_DNR:false, chrome:{declarativeNetRequest:{
  async getEnabledRulesets(){return ["cloud_public_only"]},
  async getSessionRules(){return rules},
  async updateSessionRules({removeRuleIds,addRules}:any){
    events.push("dnr:"+(addRules.length?"allow":"remove"));
    rules=rules.filter(r=>!removeRuleIds.includes(r.id)).concat(addRules);
  }},tabs:{async remove(id:number){events.push("close:"+id)}}},
  socket:{readyState:1,close(){events.push("socket-close")}},WebSocket:{OPEN:1},
  crypto,Date,setTimeout,clearTimeout,Promise,Error,Map,Set,Number,JSON,Object,
  BLOCKED_PRIVATE_ORIGINS:new Set(),cloudPublicOrigin,cloudTabRules,
  coded:(code:string,msg:string)=>new Error(code+":"+msg)};
vm.createContext(scope);
vm.runInContext(CLOUD_NATIVE_WORKER_SOURCE+"\n;globalThis.__cloud={cloudAuthorize,cloudRelease,cloudMembers,cloudReadback,cloudPending,cloudRequire};",scope);
scope.send=(message:any)=>{
  events.push(message.type+":"+message.tabId);
  const result=message.type==="cloud-admit"?{approved:true,grantId:crypto.randomUUID(),memberRevision:1,expiresAtMs:Date.now()+30_000}:{approved:true};
  queueMicrotask(()=>scope.__cloud.cloudPending.get(message.id)?.(undefined,result));
};
const c=scope.__cloud;
await c.cloudAuthorize(11,"task","https://example.com/a","r1",new AbortController().signal);
await c.cloudAuthorize(12,"task","https://example.org/b","r2",new AbortController().signal);
assert.deepEqual(events.slice(0,4),["cloud-admit:11","dnr:allow","cloud-admit:12","dnr:allow"]);
assert.equal(rules.length,2); assert.equal(c.cloudMembers.size,2);
assert.throws(()=>c.cloudRequire(11,"https://example.org/other"));
assert.throws(()=>c.cloudRequire(99,"https://example.com/"));
await c.cloudRelease(11);
assert.equal(rules.length,1);assert.equal(c.cloudMembers.has(12),true);
assert.ok(rules.every(r=>r.condition.tabIds[0]===12));
assert.equal(c.cloudMembers.has(11),false);
await c.cloudRelease(12);
assert.equal(rules.length,0);
});


it("renews the exact native member, keeps DNR and sibling expiry unchanged, and refuses replay",async()=>{
const events:any[]=[];let rules:any[]=[];
const own:Record<string,any>={"11":{ownership:"mcp",taskId:"task",mcpGroupId:4},"12":{ownership:"mcp",taskId:"task",mcpGroupId:4}};
const ctx:any={CLOUD_MODE:true,CLOUD_SUBRESOURCE_DNR:false,chrome:{declarativeNetRequest:{
  async getEnabledRulesets(){return ["cloud_public_only"]},async getSessionRules(){return rules},
  async updateSessionRules({removeRuleIds,addRules}:any){events.push({type:"dnr",removeRuleIds,addRules});rules=rules.filter(r=>!removeRuleIds.includes(r.id)).concat(addRules)}
},tabs:{async get(id:number){return {url:id===11?"https://example.com/a":"https://example.org/b",groupId:4}},async remove(id:number){events.push({type:"close",id})}}},
socket:{readyState:1,close(){events.push({type:"socket-close"})}},WebSocket:{OPEN:1},crypto,Date,setTimeout,clearTimeout,Promise,Error,Map,Set,Number,JSON,Object,
BLOCKED_PRIVATE_ORIGINS:new Set(),cloudPublicOrigin,cloudTabRules,readOwnedTabs:async()=>own,coded:(code:string,message:string)=>new Error(code+":"+message)};
vm.createContext(ctx);
vm.runInContext(CLOUD_NATIVE_WORKER_SOURCE+"\n;globalThis.c={cloudAuthorize,cloudRenew,cloudRelease,cloudMembers,cloudReadback,cloudPending};",ctx);
ctx.send=(message:any)=>{
  events.push(message);
  if(message.type==="cloud-admit"||message.type==="cloud-retire")queueMicrotask(()=>ctx.c.cloudPending.get(message.id)?.(undefined,message.type==="cloud-admit"?{approved:true,grantId:crypto.randomUUID(),memberRevision:1,expiresAtMs:Date.now()+30_000}:{approved:true}));
};
const c=ctx.c;
await c.cloudAuthorize(11,"task","https://example.com/a","r1",new AbortController().signal);
await c.cloudAuthorize(12,"task","https://example.org/b","r2",new AbortController().signal);
const first=c.cloudMembers.get(11),second=c.cloudMembers.get(12),prior=first.expiresAtMs;
const wire={type:"cloud-renew",id:crypto.randomUUID(),tabId:11,grantId:first.grantId,taskId:"task",origin:"https://example.com",memberRevision:2,previousExpiresAtMs:prior,expiresAtMs:prior+10_000};
await c.cloudRenew({...wire,id:crypto.randomUUID(),origin:"https://other.example"});
assert.equal(events.at(-1).approved,false);assert.equal(c.cloudMembers.get(11),first);
const before=JSON.stringify(rules);
await c.cloudRenew(wire);
assert.equal(events.at(-1).approved,true);assert.equal(c.cloudMembers.get(11).grantId,first.grantId);
assert.equal(c.cloudMembers.get(11).memberRevision,2);assert.equal(c.cloudMembers.get(11).expiresAtMs,wire.expiresAtMs);
assert.notEqual(c.cloudMembers.get(11),first);assert.equal(c.cloudMembers.get(12),second);assert.equal(JSON.stringify(rules),before);
await c.cloudRenew(wire);assert.equal(events.at(-1).approved,false);
await c.cloudRenew({...wire,id:crypto.randomUUID(),memberRevision:3,previousExpiresAtMs:prior,expiresAtMs:prior+20_000});assert.equal(events.at(-1).approved,false);
await c.cloudRelease(11);assert.equal(c.cloudMembers.get(12),second);
await c.cloudRelease(12);
});


it("admits only bounded tab/initiator public HTTPS resource types, not navigation",()=>{
const exact=cloudTabRules(11,"https://example.com",0,false);
const resource=cloudTabRules(11,"https://example.com",0,true);
assert.ok(exact&&resource);assert.equal(exact.length,1);assert.equal(resource.length,2);
const [exactRule]=exact,[resourceExact,collateral]=resource;
assert.ok(exactRule&&resourceExact&&collateral);
assert.deepEqual(resourceExact,exactRule);assert.equal(collateral.id,8100);
assert.deepEqual(collateral.condition.tabIds,[11]);
const r=collateral.condition;
assert.ok("initiatorDomains" in r);
assert.deepEqual(r.initiatorDomains,["example.com"]);
function permits(tab:number,initiator:string,url:string,type:string){
 return "initiatorDomains" in r && r.tabIds.includes(tab) && r.initiatorDomains.includes(initiator) && r.resourceTypes.includes(type) &&
   new RegExp(r.regexFilter).test(url);
}
assert.ok(permits(11,"example.com","https://cdn.example.org/styles.css","stylesheet"));
assert.ok(permits(11,"example.com","https://api.example.org/a","xmlhttprequest"));
for(const type of ["main_frame","sub_frame","object","websocket","other"])assert.ok(!permits(11,"example.com","https://other.example/a",type));
assert.ok(!permits(12,"example.com","https://cdn.example.org/a","script"));
assert.ok(!permits(11,"other.example","https://cdn.example.org/a","script"));
assert.ok(!permits(11,"example.com","http://cdn.example.org/a","script"));
assert.ok(!permits(11,"example.com","file:///etc/passwd","script"));
});


it("acknowledges exact native DNR retirement only after readback, preserving the sibling",async()=>{
let rules:any[]=[];const events:any[]=[];
const ctx:any={CLOUD_MODE:true,CLOUD_SUBRESOURCE_DNR:true,chrome:{declarativeNetRequest:{
 async getEnabledRulesets(){return ["cloud_public_only"]},async getSessionRules(){return rules},
 async updateSessionRules({removeRuleIds,addRules}:any){rules=rules.filter(r=>!removeRuleIds.includes(r.id)).concat(addRules)}
},tabs:{async remove(id:number){events.push({type:"close",id})}}},
socket:{readyState:1,close(){events.push({type:"socket-close"})}},WebSocket:{OPEN:1},crypto,Date,setTimeout,clearTimeout,Promise,Error,Map,Set,Number,JSON,Object,
BLOCKED_PRIVATE_ORIGINS:new Set(),cloudPublicOrigin,cloudTabRules,coded:(code:string,msg:string)=>new Error(code+":"+msg)};
vm.createContext(ctx);
vm.runInContext(CLOUD_NATIVE_WORKER_SOURCE+"\n;globalThis.c={cloudAuthorize,cloudRevoke,cloudRelease,cloudMembers,cloudPending,cloudReadback};",ctx);
ctx.send=(m:any)=>{
  events.push({message:m,rules:structuredClone(rules)});
  if(m.type==="cloud-admit"||m.type==="cloud-retire")queueMicrotask(()=>ctx.c.cloudPending.get(m.id)?.(undefined,m.type==="cloud-admit"?{approved:true,grantId:crypto.randomUUID(),memberRevision:1,expiresAtMs:Date.now()+30_000}:{approved:true}));
};
const c=ctx.c;
await c.cloudAuthorize(11,"task","https://example.com","r1",new AbortController().signal);
await c.cloudAuthorize(12,"task","https://example.org","r2",new AbortController().signal);
assert.equal(rules.length,4);
const exact=c.cloudMembers.get(11),sibling=c.cloudMembers.get(12),id=crypto.randomUUID();
await c.cloudRevoke({type:"cloud-revoke",id,tabId:11,grantId:crypto.randomUUID()});
assert.equal(events.at(-1).message.approved,false);assert.equal(rules.length,4);
await c.cloudRevoke({type:"cloud-revoke",id,tabId:11,grantId:exact.grantId});
assert.equal(events.at(-1).message.approved,true);
assert.equal(events.at(-1).rules.length,2);
assert.ok(events.at(-1).rules.every((r:any)=>r.condition.tabIds[0]===12));
assert.equal(c.cloudMembers.get(12),sibling);assert.equal(c.cloudMembers.has(11),false);
await c.cloudRevoke({type:"cloud-revoke",id:crypto.randomUUID(),tabId:11,grantId:exact.grantId});
assert.equal(events.at(-1).message.approved,true);assert.equal(rules.length,2);
await c.cloudRelease(12);
});
