import assert from "node:assert/strict";
import { test } from "@jest/globals";
import { canonicalVm2LaunchIntent, readVm2AnyLaunchIntent, vm2LaunchIntentSha256,canonicalVm2OffInstallIntent,readVm2OffInstallIntent,vm2OffInstallIntentSha256,readVm2OffAcquirePlan,vm2OffAcquirePlanSha256,canonicalVm2OffAcquirePlan } from "@vs-code-gpt/shared/browser-only-launch-contract";
import signer from "../src/vm2-launch-signer.js";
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
