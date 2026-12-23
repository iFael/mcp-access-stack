import assert from "node:assert/strict";
import { test } from "@jest/globals";
import { canonicalVm2LaunchIntent, readVm2AnyLaunchIntent, vm2LaunchIntentSha256,canonicalVm2OffInstallIntent,readVm2OffInstallIntent,vm2OffInstallIntentSha256,readVm2OffAcquirePlan,vm2OffAcquirePlanSha256,canonicalVm2OffAcquirePlan } from "@vs-code-gpt/shared/browser-only-launch-contract";
import signer from "../src/vm2-launch-signer.js";
import {readNativeSignerRotationRequest,handleNativeSignerRotationRequest,readNativeSignerRotationThroughStub,nativeSignerRotationUrl} from "../src/control-plane/vm2-launch-authority-protocol.js";
import {recordNativeSignerRotation} from "../src/control-plane/native-signer-rotation.js";
import type {AccountStorage} from "../src/control-plane/account-store.js";
import { authorityUrl, makeVm2LaunchRequest, signerUrl,offInstallSignerUrl,evidenceForVm2OffInstall,offInstallAuthorityUrl,readReservedVm2OffInstallThroughStub,signVm2OffInstallThroughBinding,handleVm2OffInstallAuthorityRequest,offAcquireSignerUrl,offAcquireAuthorityUrl,evidenceForVm2OffAcquire,readReservedVm2OffAcquireThroughStub,handleVm2OffAcquireAuthorityRequest } from "../src/control-plane/vm2-launch-authority-protocol.js";

const signerToken = "A".repeat(43), authorityToken = "B".repeat(43);
const uuid = "12345678-1234-4321-9234-123456789012";
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function fixture(version: 1 | 2 = 1) {
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign","verify"]);
  const spki = await crypto.subtle.exportKey("spki", keys.publicKey);
  const now = Date.now();
  const legacyBinding = {
    slotId: "auxiliary", slotRevision: 4, ownerUserId: "usr_" + uuid, registrationId: "brg_" + uuid,
    runtimeId: "rt_" + uuid, keyFingerprint: "1".repeat(64), mcpClientId: "mcp-" + uuid,
    siteId: "fixture", sitePolicyRevision: 3, originSha256: "2".repeat(64), profileId: "fixture",
    sourceCommit: "3".repeat(40), archiveSha256: "4".repeat(64), launcherSha256: "5".repeat(64),
    unitSha256: "6".repeat(64),
  };
  const {siteId, sitePolicyRevision, originSha256, ...base} = legacyBinding;
  const binding = version === 1 ? legacyBinding : {...base, browserProfile: "personal-public-https-v1"};
  const raw = { version, operationId: uuid, kind: "start", policyRevision: 5, binding,
    priorGeneration: 0, priorChallengeExpiresAtMs: 0, issuedAtMs: now, expiresAtMs: now + 30_000 };
  const intent = readVm2AnyLaunchIntent(raw);
  assert.ok(intent);
  const intentSha256 = await vm2LaunchIntentSha256(intent);
  assert.ok(intentSha256);
  let reads = 0, revokedAtRead = 0;
  const env = {
    MCP_VM2_LAUNCH_SIGNER_TOKEN: signerToken,
    MCP_VM2_LAUNCH_AUTHORITY_TOKEN: authorityToken,
    MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX: hex(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    MCP_VM2_LAUNCH_SIGNER_POLICY: JSON.stringify({
      version, enabled: true, policyRevision: intent.policyRevision, binding, issuerSpkiHex: hex(spki),
      issuerSpkiSha256: hex(await crypto.subtle.digest("SHA-256", spki)),
      notBeforeAtMs: now - 10, ...(version === 1 ? {expiresAtMs: now + 50_000} : {}),
    }),
    MCP_VM2_LAUNCH_AUTHORITY: {
      async readReservedLaunch(payload: unknown, suppliedToken: string) {
        assert.equal(suppliedToken, authorityToken);
        assert.deepEqual(payload, {intent,intentSha256});
        if (++reads === revokedAtRead) return null;
        return {state:"reserved",intentSha256,policyRevision:intent.policyRevision,expiresAtMs:intent.expiresAtMs};
      },
    },
  };
  return {
    keys, intent, intentSha256, env, revokeOn: (n: number) => { revokedAtRead = n; }, reads: () => reads,
    request: () => makeVm2LaunchRequest(signerUrl, signerToken, {intent,intentSha256}, AbortSignal.timeout(1000)),
  };
}

test("signs exact domain-separated reserved intent only after two authority observations", async () => {
  const x = await fixture();
  const reply = await signer.fetch(x.request(), x.env);
  assert.equal(reply.status, 200);
  assert.equal(x.reads(), 2);
  const body = await reply.json() as { signature: string };
  assert.deepEqual(Object.keys(body),["signature"]);
  assert.match(body.signature,/^[a-f0-9]{128}$/);
  assert.equal(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(body.signature,"hex"),
    new TextEncoder().encode(canonicalVm2LaunchIntent(x.intent)!)),true);
});

test("wrong caller or changed digest never reaches the independent reader", async () => {
  const x = await fixture();
  assert.equal((await signer.fetch(makeVm2LaunchRequest(signerUrl,authorityToken,{intent:x.intent,intentSha256:x.intentSha256},
    AbortSignal.timeout(1000)),x.env)).status,404);
  assert.equal((await signer.fetch(makeVm2LaunchRequest(signerUrl,signerToken,{intent:x.intent,intentSha256:"0".repeat(64)},
    AbortSignal.timeout(1000)),x.env)).status,404);
  assert.equal(x.reads(),0);
});

test("revocation between signing and reply or disabled/mismatched independent policy fails closed", async () => {
  const x = await fixture();
  x.revokeOn(2);
  assert.equal((await signer.fetch(x.request(),x.env)).status,404);
  assert.equal(x.reads(),2);
  const policy = JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY);
  policy.binding.archiveSha256 = "a".repeat(64);
  assert.equal((await signer.fetch(x.request(), {...x.env,MCP_VM2_LAUNCH_SIGNER_POLICY:JSON.stringify(policy)})).status,404);
  assert.equal(x.reads(),2);
  assert.equal(new URL(authorityUrl).hostname,"vm2-launch-authority.internal");
});


test("dynamic boot uses durable independent v2 policy but a short domain-separated intent", async () => {
  const x = await fixture(2);
  const reply = await signer.fetch(x.request(), x.env);
  assert.equal(reply.status, 200);
  assert.equal(x.reads(), 2);
  assert.ok(canonicalVm2LaunchIntent(x.intent)?.startsWith("mcp-vm2-launch-intent/v2\n"));
  const policy = JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY);
  for (const invalid of [{...policy, enabled: false}, {...policy, version: 1},
    {...policy, expiresAtMs: Date.now()+50_000},
    {...policy, binding: {...policy.binding, browserProfile:"other"}},
    {...policy, binding: {...policy.binding, siteId:"fixture"}}]) {
    assert.equal((await signer.fetch(x.request(), {...x.env,
      MCP_VM2_LAUNCH_SIGNER_POLICY:JSON.stringify(invalid)})).status,404);
  }
  x.revokeOn(4);
  assert.equal((await signer.fetch(x.request(),x.env)).status,404);
});

test("same issuer signs only exact separately reserved OFF install, never a boot intent",async()=>{
  const x=await fixture(2),now=Date.now();
  const priorIntent={...x.intent,issuedAtMs:now-1000,expiresAtMs:now-10};
  const priorIntentSha256=await vm2LaunchIntentSha256(priorIntent);
  const raw={version:1,kind:"install-off",operationId:"12345678-1234-4321-9234-123456789013",
    policyRevision:priorIntent.policyRevision,priorIntent,priorIntentSha256,priorGeneration:1,candidateKey:"a".repeat(64),grantSha256:"b".repeat(64),
    artifact:{repositoryId:"1379020190",sourceCommit:"c".repeat(40),archiveLength:8387949,archiveSha256:"d".repeat(64),
      manifestSha256:"e".repeat(64),bundleSha256:"f".repeat(64),runId:"1234",runAttempt:1,artifactId:"5678"},issuedAtMs:now,expiresAtMs:now+60_000};
  const intent=readVm2OffInstallIntent(raw);
  assert.ok(intent);
  const intentSha256=await vm2OffInstallIntentSha256(intent);assert.ok(intentSha256);
  assert.equal(readVm2AnyLaunchIntent(intent),null);
  const body={intent,intentSha256};
  const policy=JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY);policy.notBeforeAtMs=now-2000;
  let reads=0,revoke=false;
  const env={...x.env,MCP_VM2_LAUNCH_SIGNER_POLICY:JSON.stringify(policy),MCP_VM2_OFF_INSTALL_SIGNING_ENABLED:"true",
    MCP_VM2_LAUNCH_AUTHORITY:{...x.env.MCP_VM2_LAUNCH_AUTHORITY,async readReservedOffInstall(payload:unknown,token:string){
      assert.deepEqual(payload,body);assert.equal(token,authorityToken);reads++;
      return revoke&&reads===2?null:evidenceForVm2OffInstall(body);
    }}};
  const request=()=>new Request(offInstallSignerUrl,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+signerToken},body:JSON.stringify(body)});
  assert.equal((await signer.fetch(request(),{...env,MCP_VM2_OFF_INSTALL_SIGNING_ENABLED:"false"})).status,404);
  assert.equal(reads,0);
  const reply=await signer.fetch(request(),env);assert.equal(reply.status,200);assert.equal(reads,2);
  const signed=await reply.json() as {signature:string};
  assert.ok(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(signed.signature,"hex"),new TextEncoder().encode(canonicalVm2OffInstallIntent(intent)!)));
  reads=0;revoke=true;assert.equal((await signer.fetch(request(),env)).status,404);assert.equal(reads,2);
});

test("private OFF signer binding reads exact reserved evidence through actual authority route and rejects drift",async()=>{
  const x=await fixture(2),now=Date.now();
  const old={...x.intent,issuedAtMs:now-1000,expiresAtMs:now-10};
  const priorIntentSha256=await vm2LaunchIntentSha256(old);
  const intent=readVm2OffInstallIntent({version:1,kind:"install-off",operationId:"12345678-1234-4321-9234-123456789013",
    policyRevision:old.policyRevision,priorIntent:old,priorIntentSha256,priorGeneration:1,candidateKey:"a".repeat(64),grantSha256:"b".repeat(64),
    artifact:{repositoryId:"1379020190",sourceCommit:"c".repeat(40),archiveLength:8387949,archiveSha256:"d".repeat(64),
      manifestSha256:"e".repeat(64),bundleSha256:"f".repeat(64),runId:"1234",runAttempt:1,artifactId:"5678"},issuedAtMs:now,expiresAtMs:now+60_000});
  assert.ok(intent);
  const digest=await vm2OffInstallIntentSha256(intent);assert.ok(digest);
  const body={intent,intentSha256:digest};let reads=0,denied=false;
  const stub={async fetch(request:Request){
    assert.equal(request.url,offInstallAuthorityUrl);assert.equal(request.headers.get("authorization"),"Bearer "+authorityToken);
    return handleVm2OffInstallAuthorityRequest(request,authorityToken,async(v,d)=>{
      reads++;assert.deepEqual(v,intent);assert.equal(d,digest);return !denied;
    });
  }};
  assert.deepEqual(await readReservedVm2OffInstallThroughStub(stub,authorityToken,body,AbortSignal.timeout(1000)),evidenceForVm2OffInstall(body));
  denied=true;assert.equal(await readReservedVm2OffInstallThroughStub(stub,authorityToken,body,AbortSignal.timeout(1000)),null);
  assert.equal(reads,2);
  assert.equal(await readReservedVm2OffInstallThroughStub(stub,authorityToken,{...body,intentSha256:"0".repeat(64)},AbortSignal.timeout(1000)),null);
  assert.equal(reads,2);
  const binding={async fetch(url:string,init:RequestInit){
    assert.equal(url,offInstallSignerUrl);assert.equal(init.method,"POST");assert.equal(init.redirect,"error");
    assert.deepEqual(JSON.parse(String(init.body)),body);return Response.json({signature:"a".repeat(128)});
  }};
  assert.equal(await signVm2OffInstallThroughBinding(binding,signerToken,body,AbortSignal.timeout(1000)),"a".repeat(128));
  const invalid={async fetch(){return Response.json({signature:"a".repeat(128),candidate:"wrong"});}};
  assert.equal(await signVm2OffInstallThroughBinding(invalid,signerToken,body,AbortSignal.timeout(1000)),null);
});

test("acquisition uses the same issuer only in its own scope and exact private reservation",async()=>{
 const x=await fixture(2),now=Date.now(),priorIntent={...x.intent,issuedAtMs:now-1000,expiresAtMs:now-1};
 const priorIntentSha256=await vm2LaunchIntentSha256(priorIntent);
 const plan=readVm2OffAcquirePlan({version:1,kind:"acquire-off-artifact",operationId:"12345678-1234-4321-9234-123456789013",
   policyRevision:priorIntent.policyRevision,priorIntent,priorIntentSha256,priorGeneration:1,
   artifact:{repositoryId:"1379020190",sourceCommit:"c".repeat(40),archiveLength:8387949,archiveSha256:"d".repeat(64),
     manifestSha256:"e".repeat(64),bundleSha256:"f".repeat(64),runId:"1234",runAttempt:1,artifactId:"5678"},
   catalogContractRevision:"9".repeat(64),zipLength:8400000,zipSha256:"a".repeat(64),urlSha256:"b".repeat(64),issuedAtMs:now,expiresAtMs:now+60_000});
 assert.ok(plan);const planSha256=await vm2OffAcquirePlanSha256(plan);assert.ok(planSha256);
 assert.equal(readVm2OffInstallIntent(plan),null);
 const payload={plan,planSha256};let reads=0,deny=false;
 const policy=JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY);policy.notBeforeAtMs=now-2000;
 const stub={async fetch(request:Request){assert.equal(request.url,offAcquireAuthorityUrl);return handleVm2OffAcquireAuthorityRequest(request,authorityToken,
   async(p,d)=>{assert.deepEqual(p,plan);assert.equal(d,planSha256);reads++;return !deny;});}};
 const env={...x.env,MCP_VM2_LAUNCH_SIGNER_POLICY:JSON.stringify(policy),MCP_VM2_OFF_ACQUIRE_SIGNING_ENABLED:"true",
   MCP_VM2_LAUNCH_AUTHORITY:{...x.env.MCP_VM2_LAUNCH_AUTHORITY,async readReservedOffAcquire(body:unknown,token:string){
     assert.equal(token,authorityToken);return readReservedVm2OffAcquireThroughStub(stub,token,body,AbortSignal.timeout(1000));}}};
 const request=()=>new Request(offAcquireSignerUrl,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+signerToken},body:JSON.stringify(payload)});
 assert.equal((await signer.fetch(request(),{...env,MCP_VM2_OFF_ACQUIRE_SIGNING_ENABLED:"false",MCP_VM2_OFF_INSTALL_SIGNING_ENABLED:"true"})).status,404);
 assert.equal(reads,0);
 const reply=await signer.fetch(request(),env);assert.equal(reply.status,200);assert.equal(reads,2);
 const result=await reply.json() as {signature:string};
 assert.ok(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(result.signature,"hex"),new TextEncoder().encode(canonicalVm2OffAcquirePlan(plan)!)));
 deny=true;assert.equal((await signer.fetch(request(),env)).status,404);
 assert.equal(reads,3);
});

test("rotation signer requires exact terminal lineage twice, stable owner and explicit scope",async()=>{
  const x=await fixture(2),now=Date.now();
  if(x.intent.version!==2)throw new Error("fixture");
  const boot=x.intent,policy=JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY);
  const target=readVm2AnyLaunchIntent({...boot,kind:"relaunch",priorGeneration:2,priorChallengeExpiresAtMs:now-1,
    binding:{...boot.binding,sourceCommit:"a".repeat(40),archiveSha256:"b".repeat(64),unitSha256:"d".repeat(64)},
    issuedAtMs:now,expiresAtMs:now+30_000});
  assert.ok(target&&target.version===2);const intentSha256=await vm2LaunchIntentSha256(target);assert.ok(intentSha256);
  const request=()=>makeVm2LaunchRequest(signerUrl,signerToken,{intent:target,intentSha256},AbortSignal.timeout(1000));
  let reserved=0,placement=0,deny=false,drift=false;
  const env={...x.env,MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED:"true",
    MCP_VM2_LAUNCH_AUTHORITY:{
      async readReservedLaunch(payload:unknown,token:string){
        assert.equal(token,authorityToken);assert.deepEqual(payload,{intent:target,intentSha256});reserved++;
        return {state:"reserved",intentSha256,policyRevision:target.policyRevision,expiresAtMs:target.expiresAtMs};
      },
      async readNativeSignerRotation(payload:unknown,token:string){
        assert.equal(token,authorityToken);placement++;
        const q=readNativeSignerRotationRequest(payload);assert.ok(q);
        assert.deepEqual(q,{genesisBinding:boot.binding,targetBinding:target.binding,policyRevision:target.policyRevision,notBeforeAtMs:policy.notBeforeAtMs});
        const stub={async fetch(r:Request){
          assert.equal(r.url,nativeSignerRotationUrl);
          return handleNativeSignerRotationRequest(r,authorityToken,async observed=>{
            assert.deepEqual(observed,q);return deny?null:(drift&&placement===2?"6":"5").repeat(64);
          });
        }};
        return readNativeSignerRotationThroughStub(stub,token,q,AbortSignal.timeout(1000));
      },
    }};
  assert.equal((await signer.fetch(request(),{...env,MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED:"false"})).status,404);
  assert.equal(reserved,0);assert.equal(placement,0);
  let reply=await signer.fetch(request(),env);assert.equal(reply.status,200);assert.equal(reserved,2);assert.equal(placement,2);
  const signed=await reply.json() as {signature:string};
  assert.ok(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(signed.signature,"hex"),new TextEncoder().encode(canonicalVm2LaunchIntent(target)!)));
  placement=0;reserved=0;deny=true;assert.equal((await signer.fetch(request(),env)).status,404);assert.equal(placement,1);
  placement=0;reserved=0;deny=false;drift=true;assert.equal((await signer.fetch(request(),env)).status,404);assert.equal(placement,2);
  const changed=readVm2AnyLaunchIntent({...target,binding:{...target.binding,profileId:"other"}});assert.ok(changed);
  const changedSha=await vm2LaunchIntentSha256(changed);assert.ok(changedSha);
  const previous=reserved;
  reply=await signer.fetch(makeVm2LaunchRequest(signerUrl,signerToken,{intent:changed,intentSha256:changedSha},AbortSignal.timeout(1000)),env);
  assert.equal(reply.status,404);assert.equal(reserved,previous);
});

test("activation lineage is immutable, anchors exact previous release and preserves genesis across rotations",async()=>{
  const x=await fixture(2);if(x.intent.version!==2)throw new Error("fixture");
  const old=x.intent,at=Date.now()-10;
  const consent={version:1 as const,state:"approved" as const,operationId:uuid,revision:1,decidedAtMs:at,observedAtMs:at,
    facts:{ownerUserId:old.binding.ownerUserId,registrationId:old.binding.registrationId,runtimeId:old.binding.runtimeId,
      slotRevision:old.binding.slotRevision,keyFingerprint:old.binding.keyFingerprint,enrollmentOperationId:uuid,
      credentialVersion:"credential",clientId:old.binding.mcpClientId,redirectUri:"https://example.com/callback",
      profileId:old.binding.profileId,scope:"personal-public-https-v1" as const,policyRevision:old.policyRevision}};
  const records=new Map<string,unknown>();
  const store={async get(key:string){return records.get(key);},async put(key:string,value:unknown){records.set(key,value);}} as unknown as AccountStorage;
  const first={...old.binding,sourceCommit:"a".repeat(40),archiveSha256:"b".repeat(64)};
  assert.equal(await recordNativeSignerRotation(store,consent,old,x.intentSha256,1,first,"c".repeat(64),uuid),true);
  assert.equal(await recordNativeSignerRotation(store,consent,old,x.intentSha256,1,first,"c".repeat(64),uuid),false);
  const now=Date.now(),prior=readVm2AnyLaunchIntent({...old,operationId:"12345678-1234-4321-9234-123456789013",
    kind:"relaunch",binding:first,priorGeneration:1,priorChallengeExpiresAtMs:now-1,issuedAtMs:now,expiresAtMs:now+30_000});
  assert.ok(prior&&prior.version===2);const priorSha=await vm2LaunchIntentSha256(prior);assert.ok(priorSha);
  const next={...first,sourceCommit:"d".repeat(40),archiveSha256:"e".repeat(64)};
  assert.equal(await recordNativeSignerRotation(store,consent,prior,priorSha,2,{...next,profileId:"other"},"f".repeat(64),uuid),false);
  assert.equal(await recordNativeSignerRotation(store,consent,prior,priorSha,2,next,"f".repeat(64),uuid),true);
  const head=records.get("account:vm2-native-signer-lineage:v1:"+old.binding.registrationId) as {genesis:unknown;current:unknown;sequence:number};
  assert.deepEqual(head.genesis,old.binding);assert.deepEqual(head.current,next);assert.equal(head.sequence,2);
  assert.equal(await recordNativeSignerRotation(store,consent,prior,priorSha,2,{...next,sourceCommit:"1".repeat(40)},"f".repeat(64),uuid),false);
});

test("v3 recovery signs only a current exact private failed-before-peer reservation", async () => {
  const {readVm2RecoveryLaunchIntent,canonicalVm2RecoveryLaunchIntent,vm2RecoveryLaunchIntentSha256}=await import("@vs-code-gpt/shared/browser-only-launch-contract");
  const {recoverySignerUrl,makeVm2RecoveryLaunchRequest,evidenceForVm2RecoveryLaunch,readReservedVm2RecoveryLaunchThroughStub,
    handleVm2RecoveryLaunchAuthorityRequest,vm2RecoverySignerPlacementRequestSha256,readVm2RecoverySignerPlacementThroughStub,
    handleVm2RecoverySignerPlacementRequest,signVm2RecoveryLaunchThroughBinding}=await import("../src/control-plane/vm2-launch-authority-protocol.js");
  const x=await fixture(2);
  assert.equal(x.intent.version,2);
  const now=Date.now();
  const intent=readVm2RecoveryLaunchIntent({version:3,operationId:"12345678-1234-4321-9234-123456789013",kind:"recovery-relaunch",
    policyRevision:x.intent.policyRevision,binding:x.intent.binding,priorGeneration:1,
    predecessor:{kind:"failed-before-peer",operationId:x.intent.operationId,intentSha256:x.intentSha256,
      hostQuiescentSha256:"7".repeat(64),terminalSha256:"8".repeat(64)},issuedAtMs:now,expiresAtMs:now+30_000});
  assert.ok(intent);
  const intentSha256=await vm2RecoveryLaunchIntentSha256(intent);assert.ok(intentSha256);
  const body={intent,intentSha256};
  let expectedBody=body,placementReads=0,placementMutate:(proof:{state:string;requestSha256:string;placementSha256:string;grantSha256:string})=>unknown=proof=>proof;
  let reads=0, mutate:(receipt:ReturnType<typeof evidenceForVm2RecoveryLaunch>)=>unknown=(receipt)=>receipt;
  const env={...x.env,MCP_VM2_NATIVE_RECOVERY_SIGNING_ENABLED:"true",
    MCP_VM2_LAUNCH_AUTHORITY:{...x.env.MCP_VM2_LAUNCH_AUTHORITY,async readReservedRecoveryLaunch(payload:unknown,suppliedToken:string){
      assert.equal(suppliedToken,authorityToken);assert.deepEqual(payload,expectedBody);
      reads++;
      return mutate(evidenceForVm2RecoveryLaunch(expectedBody));
    },async readRecoverySignerPlacement(payload:Parameters<typeof vm2RecoverySignerPlacementRequestSha256>[0],suppliedToken:string){
      assert.equal(suppliedToken,authorityToken);assert.deepEqual(payload.request,expectedBody);
      placementReads++;
      return placementMutate({state:'recovery-placement-verified',requestSha256:await vm2RecoverySignerPlacementRequestSha256(payload),
        placementSha256:'9'.repeat(64),grantSha256:'a'.repeat(64)});
    }}};
  const request=()=>makeVm2RecoveryLaunchRequest(recoverySignerUrl,signerToken,body,AbortSignal.timeout(1000));
  assert.equal((await signer.fetch(request(),{...env,MCP_VM2_NATIVE_RECOVERY_SIGNING_ENABLED:undefined})).status,404);
  assert.equal((await signer.fetch(makeVm2RecoveryLaunchRequest(recoverySignerUrl,authorityToken,body,AbortSignal.timeout(1000)),env)).status,404);
  assert.equal((await signer.fetch(new Request(signerUrl,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+signerToken},body:JSON.stringify(body)}),env)).status,404);
  assert.equal(reads,0);
  assert.equal((await signer.fetch(request(),{...env,MCP_VM2_LAUNCH_AUTHORITY_TOKEN:signerToken})).status,404);
  assert.equal(reads,0);
  const badPolicy=JSON.parse(env.MCP_VM2_LAUNCH_SIGNER_POLICY);
  badPolicy.binding.archiveSha256="a".repeat(64);
  assert.equal((await signer.fetch(request(),{...env,MCP_VM2_LAUNCH_SIGNER_POLICY:JSON.stringify(badPolicy),MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED:"true"})).status,404);
  assert.equal(reads,0);
  for(const key of ["predecessorIntentSha256","hostQuiescentSha256","terminalSha256","state","priorGeneration","expiresAtMs"] as const){
    mutate=(e)=>({...e,[key]:null});
    assert.equal((await signer.fetch(request(),env)).status,404);
  }
  reads=0;mutate=(e)=>reads===2?null:e;
  assert.equal((await signer.fetch(request(),env)).status,404);
  assert.equal(reads,2);
  reads=0;mutate=(e)=>e;
  placementReads=0;
  const reply=await signer.fetch(request(),env);assert.equal(reply.status,200);assert.equal(reads,2);assert.equal(placementReads,2);
  const {signature}=await reply.json() as {signature:string};
  assert.equal(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(signature,"hex"),
    new TextEncoder().encode(canonicalVm2RecoveryLaunchIntent(intent)!)),true);
  assert.equal(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(signature,"hex"),
    new TextEncoder().encode(canonicalVm2LaunchIntent(x.intent)!)),false);
  const stub={fetch:(r:Request)=>handleVm2RecoveryLaunchAuthorityRequest(r,authorityToken,async(i,h)=>JSON.stringify(i)===JSON.stringify(intent)&&h===intentSha256)};
  assert.deepEqual(await readReservedVm2RecoveryLaunchThroughStub(stub,authorityToken,body,AbortSignal.timeout(1000)),evidenceForVm2RecoveryLaunch(body));
  // The immutable old signer policy can authorize a corrected official release only
  // through the recovery-specific authenticated placement and fresh grant receipt.
  const corrected=readVm2RecoveryLaunchIntent({...intent,binding:{...intent.binding,sourceCommit:"b".repeat(40),archiveSha256:"c".repeat(64),unitSha256:"d".repeat(64)}});
  assert.ok(corrected);
  const correctedDigest=await vm2RecoveryLaunchIntentSha256(corrected);assert.ok(correctedDigest);
  expectedBody={intent:corrected,intentSha256:correctedDigest};
  const correctedRequest=()=>makeVm2RecoveryLaunchRequest(recoverySignerUrl,signerToken,expectedBody,AbortSignal.timeout(1000));
  placementReads=0;placementMutate=()=>null;
  assert.equal((await signer.fetch(correctedRequest(),env)).status,404);assert.equal(placementReads,1);
  placementMutate=proof=>({...proof,requestSha256:"f".repeat(64)});
  assert.equal((await signer.fetch(correctedRequest(),env)).status,404);
  placementReads=0;placementMutate=proof=>placementReads===2?{...proof,grantSha256:"e".repeat(64)}:proof;
  assert.equal((await signer.fetch(correctedRequest(),env)).status,404);assert.equal(placementReads,2);
  placementReads=0;placementMutate=proof=>placementReads===2?{...proof,placementSha256:"e".repeat(64)}:proof;
  assert.equal((await signer.fetch(correctedRequest(),env)).status,404);assert.equal(placementReads,2);
  placementReads=0;placementMutate=proof=>proof;
  assert.equal((await signer.fetch(correctedRequest(),env)).status,200);assert.equal(placementReads,2);
  const q={genesisBinding:intent.binding,request:expectedBody,policyNotBeforeAtMs:JSON.parse(env.MCP_VM2_LAUNCH_SIGNER_POLICY).notBeforeAtMs,
    issuerSpkiSha256:JSON.parse(env.MCP_VM2_LAUNCH_SIGNER_POLICY).issuerSpkiSha256};
  const placementStub={fetch:(r:Request)=>handleVm2RecoverySignerPlacementRequest(r,authorityToken,async(p)=>
    JSON.stringify(p)===JSON.stringify(q)?{placementSha256:"9".repeat(64),grantSha256:"a".repeat(64)}:null)};
  assert.ok(await readVm2RecoverySignerPlacementThroughStub(placementStub,authorityToken,q,AbortSignal.timeout(1000)));
  const redirectResponse=()=>Response.redirect("https://invalid.example/redirect",302);
  const redirectStub={fetch:async(r:Request)=>{assert.equal(r.redirect,"manual");return redirectResponse();}};
  assert.equal(await readReservedVm2RecoveryLaunchThroughStub(redirectStub,authorityToken,expectedBody,AbortSignal.timeout(1000)),null);
  assert.equal(await readVm2RecoverySignerPlacementThroughStub(redirectStub,authorityToken,q,AbortSignal.timeout(1000)),null);
  assert.equal(await signVm2RecoveryLaunchThroughBinding({fetch:async(_url,init)=>{assert.equal(init.redirect,"manual");return redirectResponse();}},
    signerToken,expectedBody,AbortSignal.timeout(1000)),null);
  assert.equal(await readVm2RecoverySignerPlacementThroughStub(placementStub,authorityToken,{...q,issuerSpkiSha256:"f".repeat(64)},AbortSignal.timeout(1000)),null);
  for(const key of ["keyFingerprint","launcherSha256","profileId","slotRevision"] as const){
    const changed=readVm2RecoveryLaunchIntent({...corrected,binding:{...corrected.binding,[key]:key==="slotRevision"?9:key==="profileId"?"changed":"e".repeat(64)}});
    assert.ok(changed);const h=await vm2RecoveryLaunchIntentSha256(changed);assert.ok(h);
    expectedBody={intent:changed,intentSha256:h};placementReads=0;reads=0;
    assert.equal((await signer.fetch(correctedRequest(),env)).status,404);assert.equal(placementReads,0);assert.equal(reads,0);
  }
});

test("genuine recovery admission creates immutable lineage for later V2 reopen and ordinary rotation",async()=>{
  const {readVm2RecoveryLaunchIntent,vm2RecoveryLaunchIntentSha256,readVm2LaunchReceipt}=await import("@vs-code-gpt/shared/browser-only-launch-contract");
  const {recordNativeSignerRecoveryLineage,readNativeSignerLineageProof}=await import("../src/control-plane/native-signer-rotation.js");
  const {evidenceForVm2Launch}=await import("../src/control-plane/vm2-launch-authority-protocol.js");
  const x=await fixture(2);if(x.intent.version!==2)throw new Error("fixture");
  const genesis=x.intent.binding,at=JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY).notBeforeAtMs as number;
  const consent={version:1 as const,state:"approved" as const,operationId:uuid,revision:1,decidedAtMs:at,observedAtMs:at,
    facts:{ownerUserId:genesis.ownerUserId,registrationId:genesis.registrationId,runtimeId:genesis.runtimeId,
      slotRevision:genesis.slotRevision,keyFingerprint:genesis.keyFingerprint,enrollmentOperationId:uuid,
      credentialVersion:"credential",clientId:genesis.mcpClientId,redirectUri:"https://example.com/callback",
      profileId:genesis.profileId,scope:"personal-public-https-v1" as const,policyRevision:x.intent.policyRevision}};
  const records=new Map<string,unknown>();
  const store={async get(key:string){return records.get(key);},async put(key:string,value:unknown){records.set(key,value);}} as unknown as AccountStorage;
  const corrected={...genesis,sourceCommit:"a".repeat(40),archiveSha256:"b".repeat(64),unitSha256:"c".repeat(64)};
  const now=Date.now();
  const recovery=readVm2RecoveryLaunchIntent({version:3,operationId:"12345678-1234-4321-9234-123456789013",kind:"recovery-relaunch",
    policyRevision:x.intent.policyRevision,binding:corrected,priorGeneration:1,
    predecessor:{kind:"failed-before-peer",operationId:x.intent.operationId,intentSha256:x.intentSha256,
      hostQuiescentSha256:"7".repeat(64),terminalSha256:"8".repeat(64)},issuedAtMs:now,expiresAtMs:now+30_000});
  assert.ok(recovery);const digest=await vm2RecoveryLaunchIntentSha256(recovery);assert.ok(digest);
  const peer=readVm2LaunchReceipt({version:1,kind:"peer-ready",operationId:recovery.operationId,intentSha256:digest,
    observedAtMs:now,attemptId:"bca_"+uuid,browserEpoch:uuid,connectionGeneration:2,leaseExpiresAtMs:now+20_000});
  assert.ok(peer&&peer.kind==="peer-ready");
  const proofArgs={genesisBinding:genesis,targetBinding:corrected,policyRevision:recovery.policyRevision,notBeforeAtMs:at};
  const boot={version:2 as const,enabled:true as const,binding:corrected,policyRevision:recovery.policyRevision,notBeforeMs:at};
  const durable={version:1 as const,state:"admitted" as const,consentOperationId:consent.operationId,consentRevision:consent.revision,facts:consent.facts,
    sourceCommit:corrected.sourceCommit,archiveSha256:corrected.archiveSha256,catalogContractRevision:"f".repeat(64),
    firstObservedAtMs:now,lastObservedAtMs:now,connectionGeneration:2,attemptId:peer.attemptId,browserEpoch:peer.browserEpoch,
    bootOperationId:peer.operationId,bootIntentSha256:digest};
  assert.equal(await readNativeSignerLineageProof(store,consent,boot,proofArgs,durable,null),null);
  assert.equal(await recordNativeSignerRecoveryLineage(store,consent,genesis,genesis,recovery,digest,"9".repeat(64),"d".repeat(64),{...peer,connectionGeneration:1}),false);
  assert.equal(await recordNativeSignerRecoveryLineage(store,consent,genesis,genesis,recovery,digest,"0".repeat(64),"d".repeat(64),peer),false);
  assert.equal(await recordNativeSignerRecoveryLineage(store,consent,{...genesis,profileId:"other"},genesis,recovery,digest,"9".repeat(64),"d".repeat(64),peer),false);
  assert.equal(records.size,0);
  assert.equal(await recordNativeSignerRecoveryLineage(store,consent,genesis,genesis,recovery,digest,"9".repeat(64),"d".repeat(64),peer),true);
  assert.equal(await recordNativeSignerRecoveryLineage(store,consent,genesis,genesis,recovery,digest,"9".repeat(64),"d".repeat(64),peer),false);
  assert.equal(await readNativeSignerLineageProof(store,consent,boot,proofArgs,null,null),null);
  assert.equal(await readNativeSignerLineageProof(store,consent,boot,proofArgs,{...durable,bootIntentSha256:"e".repeat(64)},null),null);
  const lineageProof=await readNativeSignerLineageProof(store,consent,boot,proofArgs,durable,null);assert.ok(lineageProof);
  // Actual V2 signature path uses the unchanged native signer rotation protocol.
  const reopen=readVm2AnyLaunchIntent({...x.intent,operationId:"12345678-1234-4321-9234-123456789014",kind:"relaunch",
    binding:corrected,priorGeneration:2,priorChallengeExpiresAtMs:now-1,issuedAtMs:now,expiresAtMs:now+30_000});
  assert.ok(reopen&&reopen.version===2);const reopenSha=await vm2LaunchIntentSha256(reopen);assert.ok(reopenSha);
  const request=()=>makeVm2LaunchRequest(signerUrl,signerToken,{intent:reopen,intentSha256:reopenSha},AbortSignal.timeout(1000));
  let reads=0,rotationReads=0;
  const env={...x.env,MCP_VM2_NATIVE_SIGNER_ROTATION_ENABLED:"true",MCP_VM2_LAUNCH_AUTHORITY:{
    async readReservedLaunch(payload:unknown,token:string){assert.equal(token,authorityToken);assert.deepEqual(payload,{intent:reopen,intentSha256:reopenSha});
      reads++;return evidenceForVm2Launch({intent:reopen,intentSha256:reopenSha});},
    async readNativeSignerRotation(payload:unknown,token:string){assert.equal(token,authorityToken);rotationReads++;
      const q=readNativeSignerRotationRequest(payload);assert.ok(q);
      return readNativeSignerRotationThroughStub({fetch:(r)=>handleNativeSignerRotationRequest(r,token,
        observed=>readNativeSignerLineageProof(store,consent,boot,observed,durable,null))},token,q,AbortSignal.timeout(1000));}
  }};
  const response=await signer.fetch(request(),env);assert.equal(response.status,200);assert.equal(reads,2);assert.equal(rotationReads,2);
  const {signature}=await response.json() as {signature:string};
  assert.ok(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(signature,"hex"),new TextEncoder().encode(canonicalVm2LaunchIntent(reopen)!)));
  // Regular next release inherits the original genesis rather than replacing it.
  const next={...corrected,sourceCommit:"e".repeat(40),archiveSha256:"e".repeat(64)};
  assert.equal(await recordNativeSignerRotation(store,consent,reopen,reopenSha,3,next,"c".repeat(64),uuid),true);
  const head=records.get("account:vm2-native-signer-lineage:v1:"+genesis.registrationId) as {genesis:unknown;current:unknown;sequence:number};
  assert.deepEqual(head.genesis,genesis);assert.deepEqual(head.current,next);assert.equal(head.sequence,2);
  assert.equal(await readNativeSignerLineageProof(store,consent,boot,proofArgs,durable,null),null);
  const oldKey="account:vm2-native-signer-recovery-lineage:v1:"+genesis.registrationId;
  const oldRow=records.get(oldKey) as Record<string,unknown>;
  records.set(oldKey,{...oldRow,grantSha256:"e".repeat(64)});
  assert.equal(await readNativeSignerLineageProof(store,consent,{...boot,binding:next},{...proofArgs,targetBinding:next},
    {...durable,sourceCommit:next.sourceCommit,archiveSha256:next.archiveSha256,connectionGeneration:4},null),null);
});
