import assert from "node:assert/strict";
import {test} from "node:test";
import * as shared from "../../packages/mcp-core/src/browser-only-launch-contract.ts";
import {assertActivationRecoveryPlacementMetadata,recoveryPlacementWitnessCommitment} from "./vm2-native-rotation-witness.mjs";
import {composeRecoveryPlacementMetadata,exactRecoveryBindingDelta,recoveryGuardedConfig,recoveryBindingDelta,recoverySourceBindingState} from "./edge-vm2-recovery-metadata.mjs";
const u="12345678-1234-4321-9234-123456789012",id=n=>"12345678-1234-4321-9234-1234567890"+String(n).padStart(2,"0");
const h=c=>c.repeat(64),issuer="03d80030c70857d1bf8645448ebbe316e066010982b2ab1f2aa23555bc129e28";
const NATIVE="MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY",BOOT="MCP_VM2_HOST_LAUNCH_POLICY",REC="MCP_VM2_NATIVE_RECOVERY_ENABLED",PLACEMENT="MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY";
async function fixture(generation=1){
 const binding={slotId:"auxiliary",slotRevision:4,ownerUserId:"usr_"+u,registrationId:"brg_"+u,runtimeId:"rt_"+u,keyFingerprint:h("1"),
   mcpClientId:"mcp-"+u,profileId:"fixture",sourceCommit:"2".repeat(40),archiveSha256:h("3"),launcherSha256:h("4"),unitSha256:h("5"),browserProfile:"personal-public-https-v1"};
 const now=Date.now(),notBeforeMs=now-120000;
 const prior=shared.readVm2NativeLaunchIntent({version:generation===2?3:2,operationId:u,kind:generation===2?"recovery-relaunch":"start",
   policyRevision:5,binding,priorGeneration:generation-1,issuedAtMs:now-90000,expiresAtMs:now-60000,
   ...(generation===2?{predecessor:{kind:"failed-before-peer",operationId:id(26),intentSha256:h("1"),hostQuiescentSha256:h("2"),terminalSha256:h("3")}}:
     {priorChallengeExpiresAtMs:0})});
 assert.ok(prior);
 const boot=shared.readVm2LaunchBootAuthority({version:2,enabled:true,policyRevision:5,binding:prior.binding,notBeforeMs});assert.ok(boot);
 const priorIntentSha256=await shared.vm2NativeLaunchIntentSha256(prior);
 const terminal={version:1,kind:"failed-before-peer",operationId:u,intentSha256:priorIntentSha256,connectionGeneration:generation,hostQuiescentSha256:h("6"),proofCursorSha256:h("7"),observedAtMs:now-30000};
 const terminalSha256=await shared.vm2FailedBeforePeerTerminalSha256(terminal);
 const targetBinding=shared.readVm2LaunchBootBinding({...prior.binding,sourceCommit:"a".repeat(40),archiveSha256:h("b"),unitSha256:h("c")});
 const artifact={repositoryId:"1379020190",sourceCommit:targetBinding.sourceCommit,archiveLength:100,archiveSha256:targetBinding.archiveSha256,manifestSha256:h("d"),bundleSha256:h("e"),runId:"1234",runAttempt:1,artifactId:"54321"};
 const approval={version:1,kind:"approved-recovery-placement",operationId:u,intentSha256:priorIntentSha256,hostQuiescentSha256:terminal.hostQuiescentSha256,
   terminalSha256,binding:targetBinding,issuerSpkiSha256:issuer,artifact,approvedMigrationSha256:h("8")};
 const r={version:1,kind:"recovery-placement-install-record",approval,candidateKey:"test-candidate",grantSha256:h("9"),claimSha256:h("a"),settledSha256:h("b"),installedRecordSha256:h("c"),observedAtMs:now-1000};
 const p={version:1,operationId:id(21),activeDeploymentId:id(22),activeVersionId:id(23),expectedMainSha:"f".repeat(40),catalogContractRevision:h("d"),terminalSha256,
   approvedMigrationSha256:approval.approvedMigrationSha256,issuerSpkiSha256:issuer,targetBinding};
 const consent={version:1,state:"approved",operationId:id(24),revision:1,decidedAtMs:notBeforeMs,observedAtMs:notBeforeMs,
   facts:{ownerUserId:binding.ownerUserId,registrationId:binding.registrationId,runtimeId:binding.runtimeId,slotRevision:binding.slotRevision,keyFingerprint:binding.keyFingerprint,
   enrollmentOperationId:id(25),credentialVersion:"synthetic",clientId:binding.mcpClientId,redirectUri:"https://chatgpt.com/connector/oauth/fixture",profileId:binding.profileId,scope:binding.browserProfile,policyRevision:5}};
 const old={version:2,scope:binding.browserProfile,revision:5,clientId:binding.mcpClientId,redirectUri:consent.facts.redirectUri,profileId:binding.profileId,
   sourceCommit:binding.sourceCommit,archiveSha256:binding.archiveSha256,catalogContractRevision:p.catalogContractRevision};
 const env={GITHUB_SHA:p.expectedMainSha,[NATIVE]:JSON.stringify(old),[BOOT]:JSON.stringify(boot),MCP_VM2_LAUNCH_SIGNER_TOKEN:"not-used",MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT:"historic"};
 const w={activeDeploymentId:p.activeDeploymentId,activeVersionId:p.activeVersionId,catalogContractRevision:p.catalogContractRevision,priorIntent:prior,priorIntentSha256,
   terminal,consent,signedArtifact:artifact,approval,placementWitness:{version:1,kind:"recovery-placement-off",operationId:u,intentSha256:priorIntentSha256,
     hostQuiescentSha256:terminal.hostQuiescentSha256,terminalSha256,binding:targetBinding,issuerSpkiSha256:issuer,artifactAttestationSha256:artifact.bundleSha256,
     approvedMigrationSha256:approval.approvedMigrationSha256,observedAtMs:now-1000}};
 return {p,w,env,now,opts:{readAuthenticatedWitness:async()=>w,shared,clock:()=>now}};
}
test("authenticated typed recovery metadata changes only two release policies and adds exact approval",async()=>{
 const x=await fixture(),out=await composeRecoveryPlacementMetadata(x.p,x.env,x.opts);
 assert.deepEqual(Object.keys(out.secretValues).sort(),[NATIVE,BOOT,PLACEMENT].sort());
 assert.deepEqual(JSON.parse(out.secretValues[BOOT]).binding,x.p.targetBinding);
 assert.equal(JSON.parse(out.secretValues[BOOT]).notBeforeMs,JSON.parse(x.env[BOOT]).notBeforeMs);
 assert.equal(Object.hasOwn(JSON.parse(out.secretValues[NATIVE]),"installGrantSha256"),false);
 assert.deepEqual(JSON.parse(out.secretValues[PLACEMENT]),x.w.approval);
 assert.equal(x.env.MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT,"historic");
});
test("reject absent or changed authenticated witness, changed launcher/identity and fabricated placement",async()=>{
 const x=await fixture();
 await assert.rejects(composeRecoveryPlacementMetadata(x.p,x.env,{shared}),/UNVERIFIED/);
 for(const mutate of [
   y=>y.env.GITHUB_SHA="1".repeat(40),y=>y.w.activeVersionId=id(99), y=>y.w.terminal.connectionGeneration=2,
   y=>y.w.placementWitness.artifactAttestationSha256=h("f"),y=>y.w.approval.hostQuiescentSha256=h("f"),
   y=>y.w.placementWitness.approvedMigrationSha256=h("0"),y=>{y.p.targetBinding={...y.p.targetBinding,launcherSha256:h("f")};},
   y=>{y.p.targetBinding={...y.p.targetBinding,profileId:"other"};},y=>y.w.consent.state="revoked",
   y=>{y.w.signedArtifact={...y.w.signedArtifact,bundleSha256:h("f")};}
 ]){
   const y=await fixture();mutate(y);await assert.rejects(composeRecoveryPlacementMetadata(y.p,y.env,y.opts),/UNVERIFIED/);
 }
});
test("recovery-placement successors use the authenticated live baseline even when both mirrors are stale",async()=>{
 const x=await fixture(2),legacy=await composeRecoveryPlacementMetadata(x.p,x.env,x.opts);
 const old=JSON.parse(x.env[NATIVE]),boot=JSON.parse(x.env[BOOT]);
 const stale={sourceCommit:"3".repeat(40),archiveSha256:h("4")};
 const mirrors={...x.env,[NATIVE]:JSON.stringify({...old,...stale}),[BOOT]:JSON.stringify({...boot,binding:{...boot.binding,...stale}})};
 await assert.rejects(composeRecoveryPlacementMetadata(x.p,mirrors,x.opts),/UNVERIFIED/);
 const successor={...x.opts,sourceRecoveryState:"placement"};
 const fresh=await composeRecoveryPlacementMetadata(x.p,mirrors,successor);
 assert.deepEqual(fresh,legacy);
 const noMirrors={GITHUB_SHA:x.env.GITHUB_SHA};
 const activation=await composeRecoveryPlacementMetadata(x.p,noMirrors,{...successor,clock:()=>x.now+70000});
 assert.equal(recoveryPlacementWitnessCommitment(activation,x.w,x.env.GITHUB_SHA,x.w.approval.artifact),
   recoveryPlacementWitnessCommitment(fresh,x.w,x.env.GITHUB_SHA,x.w.approval.artifact));
});
test("successor derivation requires a v3 predecessor and exact active proof, consent and physical placement",async()=>{
 const legacy=await fixture();
 await assert.rejects(composeRecoveryPlacementMetadata(legacy.p,legacy.env,{...legacy.opts,sourceRecoveryState:"placement"}),/UNVERIFIED/);
 for(const change of [
   x=>x.w.activeVersionId=id(99),x=>x.w.terminal.connectionGeneration=1,x=>x.w.placementWitness.observedAtMs=x.now+1,
   x=>x.w.consent.state="revoked",x=>x.w.consent.facts.policyRevision++,x=>x.w.consent.facts.redirectUri="file:///tmp/policy",
   x=>{x.p.targetBinding={...x.p.targetBinding,launcherSha256:h("f")};}
 ]){
   const x=await fixture(2);change(x);
   await assert.rejects(composeRecoveryPlacementMetadata(x.p,x.env,{...x.opts,sourceRecoveryState:"placement"}),/UNVERIFIED/);
 }
});

test("observe-only and placement metadata deltas add exact bindings and preserve all others",()=>{
 const base={name:"mcp-access-stack",workers_dev:true,preview_urls:false,vars:{MCP_EDGE_ENABLED:"true"},services:[{binding:"MCP_VM2_LAUNCH_SIGNER",service:"mcp-vm2-launch-signer"}],
   secrets:{required:[NATIVE,BOOT,"MCP_CONTRACT_PREPARE_TOKEN"]}};
 const a=recoveryGuardedConfig(base,"observe"),b=recoveryGuardedConfig(base,"placement");
 assert.equal(a.vars[REC],"true");assert.equal(a.secrets.required.includes(PLACEMENT),false);assert.equal(b.secrets.required.includes(PLACEMENT),true);
 const before={MCP_SESSION:{type:"durable_object_namespace",namespace_id:"example"},[NATIVE]:{type:"secret_text"},[BOOT]:{type:"secret_text"}};
 const obs={...before,[REC]:{type:"plain_text",text:"true"}},pl={...obs,[PLACEMENT]:{type:"secret_text"}};
 const comparePreserve=(x,y,l,r)=>l==="preserve"&&r===false&&JSON.stringify(x)===JSON.stringify(y)?"unchanged":"different";
 assert.equal(exactRecoveryBindingDelta(before,obs,"observe",comparePreserve),true);
 assert.equal(exactRecoveryBindingDelta(obs,pl,"placement",comparePreserve),true);
 assert.equal(exactRecoveryBindingDelta(before,pl,"observe",comparePreserve),false);
 assert.equal(exactRecoveryBindingDelta(obs,{...pl,MCP_SESSION:{type:"durable_object_namespace",namespace_id:"changed"}},"placement",comparePreserve),false);
 assert.equal(exactRecoveryBindingDelta(obs,{...pl,[PLACEMENT]:{type:"plain_text",text:"anything"}},"placement",comparePreserve),false);
 assert.equal(recoveryBindingDelta(obs,obs,"preserve",comparePreserve),"unchanged");
 assert.equal(recoverySourceBindingState(obs,"preserve",comparePreserve),"ready");
 for(const bad of [before,pl,{...obs,[REC]:{type:"plain_text",text:"false"}},{...obs,unrelated:{type:"secret_text"}}]){
   assert.notEqual(recoveryBindingDelta(obs,bad,"preserve",comparePreserve),"unchanged");
 }
 assert.notEqual(recoverySourceBindingState(before,"preserve",comparePreserve),"ready");
 assert.equal(recoverySourceBindingState(pl,"preserve",comparePreserve),"ready");
 assert.equal(recoveryBindingDelta(pl,pl,"preserve",comparePreserve),"unchanged");
 assert.notEqual(recoverySourceBindingState(pl,"observe",comparePreserve),"ready");
 for(const lane of ["terminal","placement"]){
   assert.equal(recoverySourceBindingState(pl,lane,comparePreserve),"ready");
   assert.equal(recoveryBindingDelta(pl,pl,lane,comparePreserve),"unchanged");
   assert.equal(recoveryBindingDelta(pl,obs,lane,comparePreserve),"different");
   const malformed={...pl,[PLACEMENT]:{type:"plain_text",text:"unexpected"}};
   assert.equal(recoverySourceBindingState(malformed,lane,comparePreserve),"unverified");
 }
 for(const bad of [obs,{...pl,[PLACEMENT]:{type:"plain_text",text:"unexpected"}},
   {...pl,[PLACEMENT]:{type:"secret_text",text:"unexpected"}},
   {...pl,MCP_SESSION:{type:"durable_object_namespace",namespace_id:"changed"}}]){
   assert.notEqual(recoveryBindingDelta(pl,bad,"preserve",comparePreserve),"unchanged");
 }
});

test("recovery activation reproduces the exact stage commitment with a fresh read of the immutable witness",async()=>{
 const x=await fixture(),locator=x.w.approval.artifact;
 const stage=await composeRecoveryPlacementMetadata(x.p,x.env,x.opts);
 const sameWitness=structuredClone(x.w);
 const activation=await composeRecoveryPlacementMetadata(x.p,x.env,{shared,clock:()=>x.now+70000,readAuthenticatedWitness:async()=>sameWitness});
 assert.deepEqual(activation,stage);
 const commitment=recoveryPlacementWitnessCommitment(stage,x.w,x.env.GITHUB_SHA,locator);
 assert.equal(recoveryPlacementWitnessCommitment(activation,sameWitness,x.env.GITHUB_SHA,locator),commitment);
 // The actual immutable host receipt (not an outer observation time) is committed.
 sameWitness.placementWitness.observedAtMs++;
 const changed=await composeRecoveryPlacementMetadata(x.p,x.env,{shared,clock:()=>x.now+70000,readAuthenticatedWitness:async()=>sameWitness});
 assert.notEqual(recoveryPlacementWitnessCommitment(changed,sameWitness,x.env.GITHUB_SHA,locator),commitment);
 assert.notEqual(recoveryPlacementWitnessCommitment(stage,x.w,"a".repeat(40),locator),commitment);
});
test("activation diagnostics publish only the fixed phase, never invalid plan contents",async()=>{
 const seen=[],previous=console.error;
 console.error=(...args)=>seen.push(args);
 try{
  await assert.rejects(assertActivationRecoveryPlacementMetadata({EDGE_VM2_ROLLOUT_LANE:"recovery-placement",
    MCP_VM2_RECOVERY_METADATA_PLAN:"synthetic-secret-invalid-json"}));
  assert.deepEqual(seen,[["EDGE_CATALOG_VM2_RECOVERY_FAILED phase=PROTECTED_PLAN"]]);
 }finally{console.error=previous;}
});
