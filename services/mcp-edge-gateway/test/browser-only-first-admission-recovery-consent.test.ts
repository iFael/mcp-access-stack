import { describe, expect, it, jest } from "@jest/globals";
import type { Vm2LaunchBootBinding } from "@vs-code-gpt/shared/browser-only-launch-contract";
import type { AccountStorage } from "../src/control-plane/account-store.js";
import type { DeviceAdminDashboard } from "../src/control-plane/device-admin-dashboard.js";
import type { PendingBrowserOnlyEnrollment } from "../src/control-plane/browser-only-pending-enrollment.js";
import type { BrowserOnlyInitialEnrollmentPolicy } from "../src/control-plane/runtime.js";

const oldId="12345678-1234-4234-8234-123456789abc",nextId="22345678-1234-4234-8234-123456789abc",other="32345678-1234-4234-8234-123456789abc";
const h=(c:string)=>c.repeat(64);
const binding:Vm2LaunchBootBinding={slotId:"auxiliary",slotRevision:1,ownerUserId:"usr_"+oldId,registrationId:"brg_"+oldId,
  runtimeId:"rt_"+oldId,keyFingerprint:h("a"),mcpClientId:"mcp-"+oldId,profileId:"sample",sourceCommit:"f".repeat(40),
  archiveSha256:h("b"),launcherSha256:h("c"),unitSha256:h("d"),browserProfile:"personal-public-https-v1"};
const facts={ownerUserId:binding.ownerUserId,registrationId:binding.registrationId,runtimeId:binding.runtimeId,slotRevision:1,
  keyFingerprint:binding.keyFingerprint,clientId:binding.mcpClientId,profileId:binding.profileId,scope:binding.browserProfile,credentialVersion:"v1"};
let now=0,allowBudget=true,passwordChecks=0;
jest.unstable_mockModule("@mcp-access-stack/mcp-owner-auth",()=>({
  verifyPinnedOwnerPassword:async(_tx:unknown,_owner:string,_version:string,password:string)=>{
    passwordChecks++;return password==="owner-test-only";
  },
}));
jest.unstable_mockModule("../src/control-plane/account-store.js",()=>({
  pendingBrowserOnlyEnrollmentKey:()=>"pending",
}));
jest.unstable_mockModule("../src/control-plane/device-admin-dashboard.js",()=>({
  dashboardTransaction:(tx:AccountStorage)=><T>(work:(storage:AccountStorage)=>Promise<T>)=>work(tx),
  reserveBrowserOnlyPasswordAttempt:async()=>allowBudget,
}));
jest.unstable_mockModule("../src/control-plane/browser-only-pending-enrollment.js",()=>({
  readPendingBrowserOnlyEnrollment:async(row:unknown)=>row,
}));
jest.unstable_mockModule("../src/control-plane/native-browser-provider-authority.js",()=>({
  readCurrentNativeBrowserProviderConsent:async()=>({facts,operationId:other,revision:1,observedAtMs:now-2000}),
  nativeBrowserProviderAuthorityKey:()=>"admitted",
}));
const recovery=await import("../src/control-plane/browser-only-first-admission-recovery-consent.js");

describe("first-admission recovery owner grant",()=>{
  it("requires real owner confirmation, pins exact corrected placement and consumes only one bounded successor",async()=>{
    now=Date.now();allowBudget=true;passwordChecks=0;
    let configured=true,actorValid=true;
    const expired=new Date(now-10000).toISOString();
    const policy={slot:{registrationId:binding.registrationId},expiresAt:expired,nativeProvider:{
      sourceCommit:binding.sourceCommit,archiveSha256:binding.archiveSha256,catalogContractRevision:h("9"),stillConfigured:()=>configured},
      deploymentIngress:{ingressSha256:h("8"),stillConfigured:()=>configured}} as unknown as BrowserOnlyInitialEnrollmentPolicy;
    const pending={operationId:oldId,grant:{expiresAt:expired},commitObservation:{credentialVersion:"v1"}} as unknown as PendingBrowserOnlyEnrollment;
    const context:import("../src/control-plane/browser-only-first-admission-recovery-consent.js").FirstAdmissionRecoveryContext={
      terminal:{version:1,kind:"failed-before-peer",operationId:oldId,intentSha256:h("e"),connectionGeneration:1,
        hostQuiescentSha256:h("f"),proofCursorSha256:h("1"),observedAtMs:now-1000},
      binding,issuerSpkiSha256:h("2"),placementSha256:h("3")};
    const rows=new Map<string,unknown>([["pending",pending]]);
    const storage:AccountStorage={async get<T>(key:string){return rows.get(key) as T|undefined;},
      async put<T>(key:string,row:T){rows.set(key,structuredClone(row));},async delete(key:string){return rows.delete(key);}};
    const owner={readBrowserOnlyConnectionOwner:async()=>actorValid?{
      userId:binding.ownerUserId,credentialVersion:"v1",expiresAt:now+100000,sessionStorageKey:"owner-session"}:null} as unknown as DeviceAdminDashboard;
    const controller=new recovery.BrowserOnlyFirstAdmissionRecoveryConsent(storage,owner,()=>policy,async()=>context,work=>work());
    const request=new Request("https://example.test/setup/vm2",{method:"POST"});
    const read=()=>recovery.readFirstAdmissionRecoveryGrant(storage,policy,pending,context);
    const reserve=(op:string,deadline=now+10000)=>recovery.reserveFirstAdmissionRecoveryGrant(storage,policy,pending,context,op,h("5"),deadline);
    expect(await read()).toBeNull();expect(await reserve(nextId)).toBe(false);
    actorValid=false;expect(await controller.begin(request)).toBeNull();actorValid=true;
    const draft=await controller.begin(request);expect(draft).not.toBeNull();if(!draft)throw new Error("missing draft");
    expect(await read()).toBeNull();
    allowBudget=false;
    expect(await controller.confirm(request,draft.operationId,draft.confirmationDigest,"owner-test-only")).toBe("denied");
    expect(passwordChecks).toBe(0);allowBudget=true;
    expect(await controller.confirm(request,draft.operationId,draft.confirmationDigest,"wrong")).toBe("denied");
    expect(passwordChecks).toBe(1);expect(await read()).toBeNull();
    expect(await controller.confirm(request,draft.operationId,draft.confirmationDigest,"owner-test-only")).toBe("recorded");
    expect(passwordChecks).toBe(2);
    const grant=await read();expect(grant).not.toBeNull();if(!grant)throw new Error("missing grant");
    expect(grant.facts.originalGrantExpiresAt).toBe(expired);expect(grant.facts.placementSha256).toBe(context.placementSha256);
    expect(grant.state).toBe("approved");expect(await controller.begin(request)).toBeNull();
    expect(await controller.confirm(request,draft.operationId,draft.confirmationDigest,"owner-test-only")).toBe("denied");
    expect(await recovery.readFirstAdmissionRecoveryGrant(storage,policy,pending,{...context,placementSha256:h("4")})).toBeNull();
    expect(await recovery.readFirstAdmissionRecoveryGrant(storage,policy,pending,{...context,issuerSpkiSha256:h("4")})).toBeNull();
    expect(await reserve(oldId)).toBe(false);expect(await reserve(nextId,grant.expiresAtMs+1)).toBe(false);
    configured=false;expect(await reserve(nextId)).toBe(false);configured=true;
    rows.set("admitted",{});expect(await reserve(nextId)).toBe(false);rows.delete("admitted");
    expect(await reserve(nextId)).toBe(true);expect(await reserve(other)).toBe(false);
    expect(await recovery.readReservedFirstAdmissionRecoveryGrant(storage,policy,pending,context,other,h("5"))).toBeNull();
    expect(await recovery.consumeFirstAdmissionRecoveryGrant(storage,policy,pending,context,other,h("5"))).toBe(false);
    expect(await recovery.readReservedFirstAdmissionRecoveryGrant(storage,policy,pending,context,nextId,h("6"))).toBeNull();
    expect(await recovery.consumeFirstAdmissionRecoveryGrant(storage,policy,pending,context,nextId,h("6"))).toBe(false);
    const reserved=await recovery.readReservedFirstAdmissionRecoveryGrant(storage,policy,pending,context,nextId,h("5"));
    expect(reserved).not.toBeNull();if(!reserved?.reservedExpiresAtMs)throw new Error("missing reservation");
    expect(await recovery.firstAdmissionRecoveryGrantSha256(grant)).toBe(await recovery.firstAdmissionRecoveryGrantSha256(reserved));
    const clock=jest.spyOn(Date,"now").mockReturnValue(reserved.reservedExpiresAtMs);
    try{
      expect(Date.now()).toBeLessThan(grant.expiresAtMs);
      expect(await recovery.readReservedFirstAdmissionRecoveryGrant(storage,policy,pending,context,nextId,h("5"))).toBeNull();
      expect(await recovery.consumeFirstAdmissionRecoveryGrant(storage,policy,pending,context,nextId,h("5"))).toBe(false);
    }finally{clock.mockRestore();}
    expect(await recovery.consumeFirstAdmissionRecoveryGrant(storage,policy,pending,context,nextId,h("5"))).toBe(true);
    expect(await read()).toBeNull();expect(await reserve(other)).toBe(false);expect(await controller.begin(request)).toBeNull();
    expect(rows.get("pending")).toEqual(pending);
  });
});

