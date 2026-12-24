import assert from "node:assert/strict";
import { test } from "@jest/globals";
import { vm2FailedBeforePeerTerminalSha256,vm2HostFailedQuiescentSha256,type Vm2LaunchBootBinding,type Vm2LaunchBootIntent,
 type Vm2RecoveryLaunchIntent,type Vm2HostFailedQuiescent } from "@vs-code-gpt/shared/browser-only-launch-contract";
import { reserveVm2NativeLaunch,recordVm2NativeLaunchReceipt,markVm2LaunchUnconfirmed,
 readVm2FailedLaunchSnapshot,reconcileVm2FailedBeforePeer,readVm2LaunchBack,reserveVm2RecoveryLaunch,
 readCurrentVm2RecoveryReservation,recordVm2RecoveryLaunchReceipt,recordVm2NativeAnyPeerReadyInTransaction,
 recordVm2NativeAnyLaunchReceipt,recordVm2RecoveryPlacement,readRecoveryHistoricalProofCeiling,type Vm2LaunchStorage,type Vm2LaunchTransaction } from "../src/control-plane/browser-only-launch-intent.js";
import { verifiedRecoveryPlacementApproval, matchesVm2RecoveryPlacementWitness,readVerifiedRecoveryPlacementContext,
 type Vm2RecoveryPlacementApproval } from "../src/control-plane/native-recovery-placement.js";
import type { BrowserOnlyInitialEnrollmentPolicy } from "../src/control-plane/runtime.js";

const id=(n:number)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const digest="d".repeat(64);
const binding:Vm2LaunchBootBinding={slotId:"auxiliary",slotRevision:1,ownerUserId:"usr_"+id(1),registrationId:"brg_"+id(2),
 runtimeId:"rt_"+id(3),keyFingerprint:digest,mcpClientId:"mcp-"+id(4),profileId:"fixture",sourceCommit:"a".repeat(40),
 archiveSha256:digest,launcherSha256:digest,unitSha256:digest,browserProfile:"personal-public-https-v1"};
function fixture(){
 let rows=new Map<string,unknown>(),now=Date.now()-10000;
 const start=now,old:Vm2LaunchBootIntent={version:2,operationId:id(5),kind:"start",policyRevision:1,binding,
  priorGeneration:0,priorChallengeExpiresAtMs:0,issuedAtMs:start,expiresAtMs:start+500};
 const db:Vm2LaunchStorage={async transaction<T>(work:(tx:Vm2LaunchTransaction)=>Promise<T>){
  const staged=new Map(rows),r=await work({
   async get<R>(k:string){return staged.get(k) as R|undefined;},
   async put<R>(k:string,v:R){staged.set(k,structuredClone(v));},
   async delete(k:string){return staged.delete(k);}});rows=staged;return r;
 }};
 const ports={now:()=>now,readAuthority:async()=>({version:2,enabled:true,policyRevision:1,binding,notBeforeMs:start}),
  verifyPriorOff:async()=>true,verifyReceipt:async()=>true};
 const at=(delta:number)=>{now=start+delta;};
 async function failure(){
  const r=await reserveVm2NativeLaunch(db,old,ports);assert.equal(r.kind,"reserved");if(r.kind!=="reserved")throw Error();
  at(2);
  const host={version:1 as const,kind:"host-claimed" as const,operationId:old.operationId,intentSha256:r.intentSha256,observedAtMs:now};
  assert.equal((await recordVm2NativeLaunchReceipt(db,host,ports)).kind,"recorded");
  assert.equal(await markVm2LaunchUnconfirmed(db,old.operationId,r.intentSha256),true);
  assert.equal(await db.transaction(tx=>readVm2FailedLaunchSnapshot(tx,now)),null);
  at(501);
  const snap=await db.transaction(tx=>readVm2FailedLaunchSnapshot(tx,now));assert.ok(snap);
  const witness:Vm2HostFailedQuiescent={version:1,kind:"host-failed-quiescent",operationId:old.operationId,intentSha256:r.intentSha256,
   policyRevision:1,binding,connectionGeneration:1,intentExpiresAtMs:old.expiresAtMs,observedAtMs:now,reason:"startup-exit-before-peer"};
  return {r,host,snap,witness};
 }
 return {db,old,ports,at,failure,start,now:()=>now};
}

test("failed host claim is separately terminal only with expired intent and independent quiescent proof",async()=>{
 const f=fixture(),{r,host,snap,witness}=await f.failure();
 const p={now:f.now,verifyQuiescent:async()=>digest};
 assert.equal(await reconcileVm2FailedBeforePeer(f.db,snap,{...witness,connectionGeneration:2},p),null);
 assert.equal(await reconcileVm2FailedBeforePeer(f.db,snap,witness,{...p,verifyQuiescent:async()=>null}),null);
 const term=await reconcileVm2FailedBeforePeer(f.db,snap,witness,p);assert.ok(term);
 assert.equal(term.kind,"failed-before-peer");
 assert.equal((await readVm2LaunchBack(f.db,f.old.operationId,r.intentSha256))?.phase,"failed-before-peer");
 assert.equal((await recordVm2NativeLaunchReceipt(f.db,host,f.ports)).kind,"denied");
 assert.equal(await markVm2LaunchUnconfirmed(f.db,f.old.operationId,r.intentSha256),false);
 assert.deepEqual(await reconcileVm2FailedBeforePeer(f.db,snap,witness,p),term);
});
test("reserve exact failed predecessor + one-use grant, establish real generation 2, then ordinary v2 relaunch",async()=>{
 const f=fixture(),{snap,witness}=await f.failure(),term=await reconcileVm2FailedBeforePeer(f.db,snap,witness,{now:f.now,verifyQuiescent:async()=>digest});
 assert.ok(term);const terminalSha256=await vm2FailedBeforePeerTerminalSha256(term);assert.ok(terminalSha256);
 f.at(502);const i:Vm2RecoveryLaunchIntent={version:3,operationId:id(6),kind:"recovery-relaunch",policyRevision:1,binding,
 priorGeneration:1,predecessor:{kind:"failed-before-peer",operationId:term.operationId,intentSha256:term.intentSha256,
 hostQuiescentSha256:term.hostQuiescentSha256,terminalSha256},issuedAtMs:f.now(),expiresAtMs:f.start+1000};
 const reports:string[][]=[];
 const p={...f.ports,verifyAndReserveGrant:async()=>true,report:(stage:string,certainty?:string)=>reports.push([stage,certainty??""])};
 assert.equal((await reserveVm2RecoveryLaunch(f.db,{...i,priorGeneration:2},p)).kind,"denied");
 assert.deepEqual(reports.at(-1),["reservation-predecessor","not-reserved"]);
 assert.equal((await reserveVm2RecoveryLaunch(f.db,i,{...p,readAuthority:async()=>null})).kind,"denied");
 assert.deepEqual(reports.at(-1),["reservation-authority","not-reserved"]);
 assert.equal((await reserveVm2RecoveryLaunch(f.db,i,{...p,readAuthority:async(_tx,_intent,report)=>{
   report?.("recovery-placement");return null;
 }})).kind,"denied");
 assert.deepEqual(reports.at(-1),["recovery-placement","not-reserved"]);
 assert.equal((await reserveVm2RecoveryLaunch(f.db,i,{...p,verifyAndReserveGrant:async()=>false})).kind,"unconfirmed");
 assert.deepEqual(reports.at(-1),["reservation-proof","indeterminate"]);
 assert.equal((await reserveVm2RecoveryLaunch(f.db,i,{...p,now:()=>i.expiresAtMs})).kind,"denied");
 assert.deepEqual(reports.at(-1),["launch-deadline","not-reserved"]);
 let expiredInAuthority=false;
 assert.equal((await reserveVm2RecoveryLaunch(f.db,i,{...p,
   now:()=>expiredInAuthority?i.expiresAtMs:f.now(),
   readAuthority:async()=>{expiredInAuthority=true;return f.ports.readAuthority();},
 })).kind,"denied");
 assert.deepEqual(reports.at(-1),["launch-deadline","not-reserved"]);
 assert.equal((await reserveVm2NativeLaunch(f.db,{...f.old,operationId:id(6),issuedAtMs:f.now(),expiresAtMs:i.expiresAtMs},f.ports)).kind,"denied");
 const r=await reserveVm2RecoveryLaunch(f.db,i,p);assert.equal(r.kind,"reserved");if(r.kind!=="reserved")throw Error();
 assert.deepEqual(reports.at(-1),["launch-deadline","reserved"]);
 assert.equal((await f.db.transaction(tx=>readCurrentVm2RecoveryReservation(tx)))?.intent.priorGeneration,1);
 assert.equal((await reserveVm2RecoveryLaunch(f.db,i,p)).kind,"denied");
 assert.equal((await recordVm2RecoveryLaunchReceipt(f.db,{version:1,kind:"host-claimed",operationId:i.operationId,intentSha256:r.intentSha256,
 observedAtMs:f.now()},f.ports)).kind,"recorded");
 f.at(503);
 const peer={version:1,kind:"peer-ready",operationId:i.operationId,intentSha256:r.intentSha256,observedAtMs:f.now(),
 leaseExpiresAtMs:f.start+800,attemptId:"bca_"+id(7),browserEpoch:id(8),connectionGeneration:2};
 assert.equal(await f.db.transaction(tx=>recordVm2NativeAnyPeerReadyInTransaction(tx,{...peer,connectionGeneration:1},f.ports)),null);
 assert.equal((await f.db.transaction(tx=>recordVm2NativeAnyPeerReadyInTransaction(tx,peer,f.ports)))?.peerReady.connectionGeneration,2);
 f.at(801);
 assert.equal((await recordVm2NativeAnyLaunchReceipt(f.db,{version:1,kind:"slot-off",operationId:i.operationId,intentSha256:r.intentSha256,
  attemptId:peer.attemptId,browserEpoch:peer.browserEpoch,connectionGeneration:2,observedAtMs:f.now(),challengeExpiresAtMs:peer.leaseExpiresAtMs},f.ports)).kind,"recorded");
 assert.equal((await reserveVm2NativeLaunch(f.db,{...f.old,kind:"relaunch",operationId:id(9),priorGeneration:2,
  priorChallengeExpiresAtMs:peer.leaseExpiresAtMs,issuedAtMs:f.now(),expiresAtMs:f.start+1200},f.ports)).kind,"reserved");
});

test("lost recovery commit acknowledgement is reported as indeterminate even when the reservation exists",async()=>{
 const f=fixture(),{snap,witness}=await f.failure();
 const terminal=await reconcileVm2FailedBeforePeer(f.db,snap,witness,{now:f.now,verifyQuiescent:async()=>digest});
 assert.ok(terminal);
 const terminalSha256=await vm2FailedBeforePeerTerminalSha256(terminal);
 assert.ok(terminalSha256);
 f.at(502);
 const intent:Vm2RecoveryLaunchIntent={version:3,operationId:id(6),kind:"recovery-relaunch",policyRevision:1,binding,
   priorGeneration:1,predecessor:{kind:"failed-before-peer",operationId:terminal.operationId,intentSha256:terminal.intentSha256,
   hostQuiescentSha256:terminal.hostQuiescentSha256,terminalSha256},issuedAtMs:f.now(),expiresAtMs:f.start+1000};
 const lostResult:Vm2LaunchStorage={async transaction(work){
   await f.db.transaction(work);
   throw Error("fixture lost commit acknowledgement");
 }};
 const reports:string[][]=[];
 let wrote=0;
 const result=await reserveVm2RecoveryLaunch(lostResult,intent,{...f.ports,
   report:(stage,certainty)=>reports.push([stage,certainty??""]),
   verifyAndReserveGrant:async tx=>{await tx.put("fixture-grant","reserved");wrote++;return true;}});
 assert.equal(result.kind,"unconfirmed");
 assert.deepEqual(reports.at(-1),["reservation-storage","indeterminate"]);
 assert.equal((await f.db.transaction(tx=>readCurrentVm2RecoveryReservation(tx)))?.phase,"reserved");
 assert.equal(await f.db.transaction(tx=>tx.get("fixture-grant")),"reserved");
 assert.equal(wrote,1);
});
test("placement needs matching current typed approval and authenticated host evidence; never bare digest",async()=>{
 const f=fixture(),{snap,witness}=await f.failure(),term=await reconcileVm2FailedBeforePeer(f.db,snap,witness,{now:f.now,verifyQuiescent:async()=>digest});
 assert.ok(term);const terminalSha256=await vm2FailedBeforePeerTerminalSha256(term);assert.ok(terminalSha256);
 const target={...binding,sourceCommit:"b".repeat(40),archiveSha256:"a".repeat(64)};
 const a:Vm2RecoveryPlacementApproval={version:1,kind:"approved-recovery-placement",operationId:term.operationId,intentSha256:term.intentSha256,
 hostQuiescentSha256:term.hostQuiescentSha256,terminalSha256,binding:target,issuerSpkiSha256:digest,
 artifact:{repositoryId:"1379020190",sourceCommit:target.sourceCommit,archiveLength:123,archiveSha256:target.archiveSha256,
 manifestSha256:digest,bundleSha256:"b".repeat(64),runId:"1",runAttempt:1,artifactId:"1"},approvedMigrationSha256:"c".repeat(64)};
 let configured=true;
 const raw=JSON.stringify(a);
 const policy={nativeRecoveryEnabled:()=>true,recoveryPlacementApproval:raw,recoveryPlacementStillConfigured:()=>configured,
 nativeProvider:{stillConfigured:()=>true,sourceCommit:target.sourceCommit,archiveSha256:target.archiveSha256},
 deploymentIngress:{stillConfigured:()=>true}} as unknown as BrowserOnlyInitialEnrollmentPolicy;
 assert.equal(await verifiedRecoveryPlacementApproval(digest,policy,term,target),null);
 assert.deepEqual(await verifiedRecoveryPlacementApproval(raw,policy,term,target),a);
 const w={version:1,kind:"recovery-placement-off",operationId:term.operationId,intentSha256:term.intentSha256,
 hostQuiescentSha256:term.hostQuiescentSha256,terminalSha256,binding:target,issuerSpkiSha256:digest,
 artifactAttestationSha256:a.artifact.bundleSha256,approvedMigrationSha256:a.approvedMigrationSha256,observedAtMs:Date.now()};
 assert.equal(matchesVm2RecoveryPlacementWitness({...w,artifactAttestationSha256:digest},a),false);
 assert.equal(await recordVm2RecoveryPlacement(f.db,{...w,binding:{...binding,unitSha256:"e".repeat(64)}},async()=>true),false);
 assert.equal(await recordVm2RecoveryPlacement(f.db,w,async()=>false),false);
 assert.equal(await recordVm2RecoveryPlacement(f.db,w,async(_tx,p)=>matchesVm2RecoveryPlacementWitness(p,a)),true);
 const ctx=await f.db.transaction(tx=>readVerifiedRecoveryPlacementContext(tx,policy,term,target));assert.ok(ctx);
 configured=false;
 assert.equal(await f.db.transaction(tx=>readVerifiedRecoveryPlacementContext(tx,policy,term,target)),null);
});

test("a failed V3 can expose only its exact historical signed proof ceiling, not a new live grant",async()=>{
 const f=fixture(),{snap,witness}=await f.failure(),term=await reconcileVm2FailedBeforePeer(f.db,snap,witness,{now:f.now,verifyQuiescent:async()=>digest});
 assert.ok(term);const terminalSha256=await vm2FailedBeforePeerTerminalSha256(term);assert.ok(terminalSha256);
 f.at(502);const i:Vm2RecoveryLaunchIntent={version:3,operationId:id(6),kind:"recovery-relaunch",policyRevision:1,binding,
  priorGeneration:1,predecessor:{kind:"failed-before-peer",operationId:term.operationId,intentSha256:term.intentSha256,
  hostQuiescentSha256:term.hostQuiescentSha256,terminalSha256},issuedAtMs:f.now(),expiresAtMs:f.start+1000};
 const r=await reserveVm2RecoveryLaunch(f.db,i,{...f.ports,verifyAndReserveGrant:async()=>true});assert.equal(r.kind,"reserved");if(r.kind!=="reserved")throw Error();
 assert.equal((await recordVm2RecoveryLaunchReceipt(f.db,{version:1,kind:"host-claimed",operationId:i.operationId,intentSha256:r.intentSha256,
  observedAtMs:f.now()},f.ports)).kind,"recorded");
 assert.equal(await f.db.transaction(tx=>readRecoveryHistoricalProofCeiling(tx,2,2,f.now())),null);
 f.at(1001);
 const h=await f.db.transaction(tx=>readRecoveryHistoricalProofCeiling(tx,2,2,f.now()));
 assert.deepEqual(h,{intent:i,intentSha256:r.intentSha256,terminal:term});
 assert.equal(await f.db.transaction(tx=>readRecoveryHistoricalProofCeiling(tx,2,3,f.now())),null);
});

test("stale immutable host witness needs authenticated fresh readback; original digest is preserved",async()=>{
 const f=fixture(),{snap,witness}=await f.failure();f.at(20_001);
 const p={now:f.now,verifyQuiescent:async()=>digest};
 assert.equal(await reconcileVm2FailedBeforePeer(f.db,snap,witness,p),null);
 assert.equal(await reconcileVm2FailedBeforePeer(f.db,snap,witness,{...p,readbackObservedAtMs:witness.observedAtMs-1}),null);
 const t=await reconcileVm2FailedBeforePeer(f.db,snap,witness,{...p,readbackObservedAtMs:f.now()});
 assert.ok(t);assert.equal(t.hostQuiescentSha256,await vm2HostFailedQuiescentSha256(witness));
});
