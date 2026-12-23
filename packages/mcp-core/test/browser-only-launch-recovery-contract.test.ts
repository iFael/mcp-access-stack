import assert from "node:assert/strict";
import { test } from "@jest/globals";
import * as c from '../src/browser-only-launch-contract.js';
const old='11111111-1111-4111-8111-111111111111', next='22222222-2222-4222-8222-222222222222', d='d'.repeat(64), h='a'.repeat(64), t='b'.repeat(64), p='c'.repeat(64);
const binding={slotId:'auxiliary',slotRevision:1,ownerUserId:'usr_'+old,registrationId:'brg_'+old,runtimeId:'rt_'+old,keyFingerprint:d,mcpClientId:'mcp-'+old,profileId:'x',sourceCommit:'a'.repeat(40),archiveSha256:d,launcherSha256:h,unitSha256:t,browserProfile:'personal-public-https-v1'};
const physical={version:1,kind:'host-failed-quiescent',operationId:old,intentSha256:d,policyRevision:1,binding,connectionGeneration:1,intentExpiresAtMs:1200,observedAtMs:1201,reason:'startup-exit-before-peer'};
const terminal={version:1,kind:'failed-before-peer',operationId:old,intentSha256:d,connectionGeneration:1,hostQuiescentSha256:h,proofCursorSha256:p,observedAtMs:1202};
const intent={version:3,operationId:next,kind:'recovery-relaunch',policyRevision:1,binding,priorGeneration:1,predecessor:{kind:'failed-before-peer',operationId:old,intentSha256:d,hostQuiescentSha256:h,terminalSha256:t},issuedAtMs:1203,expiresAtMs:1303};
const reorder=(o: Record<string, unknown>)=>Object.fromEntries(Object.entries(o).reverse());
test('v3 requires a typed failed predecessor and has a canonical commitment', async()=> {
  assert.equal(typeof c.readVm2RecoveryLaunchIntent,'function'); assert.deepEqual(c.readVm2RecoveryLaunchIntent(intent),intent);
  assert.equal(c.readVm2AnyLaunchIntent(intent),null);
  assert.deepEqual(c.readVm2NativeLaunchIntent(intent),intent);
  assert.equal(c.canonicalVm2RecoveryLaunchIntent(intent),'mcp-vm2-launch-intent/v3\n'+JSON.stringify(intent));
  assert.equal(await c.vm2RecoveryLaunchIntentSha256(intent),await c.vm2RecoveryLaunchIntentSha256({...reorder(intent),binding:reorder(binding),predecessor:reorder(intent.predecessor)}));
  for(const malformed of [{...intent,priorChallengeExpiresAtMs:1},{...intent,operationId:old},{...intent,priorGeneration:0},{...intent,priorGeneration:Number.MAX_SAFE_INTEGER},{...intent,expiresAtMs:61204},{...intent,expiresAtMs:1203},{...intent,predecessor:{...intent.predecessor,hostQuiescentSha256:null}},{...intent,predecessor:{...intent.predecessor,kind:'slot-off'}}]) assert.equal(c.readVm2RecoveryLaunchIntent(malformed),null);
});
test('physical evidence cannot be decoded as a peer receipt and requires expired intent', async()=>{
  assert.equal(typeof c.readVm2HostFailedQuiescent,'function');
  assert.deepEqual(c.readVm2HostFailedQuiescent(physical),physical);
  assert.equal(c.readVm2LaunchReceipt(physical),null);
  assert.equal(c.canonicalVm2HostFailedQuiescent(physical),'mcp-vm2-host-failed-quiescent/v1\n'+JSON.stringify(physical));
  assert.equal(await c.vm2HostFailedQuiescentSha256(physical),await c.vm2HostFailedQuiescentSha256({...reorder(physical),binding:reorder(binding)}));
  for(const malformed of [{...physical,observedAtMs:1199},{...physical,attemptId:'invented'},{...physical,connectionGeneration:0},{...physical,reason:'unknown'}]) assert.equal(c.readVm2HostFailedQuiescent(malformed),null)
});
test('terminal digest separately binds the physical and proof cursor commitments',async()=>{
  assert.equal(typeof c.readVm2FailedBeforePeerTerminal,'function'); assert.deepEqual(c.readVm2FailedBeforePeerTerminal(terminal),terminal); assert.equal(c.readVm2LaunchReceipt(terminal),null);
  assert.equal(c.canonicalVm2FailedBeforePeerTerminal(terminal),'mcp-vm2-failed-before-peer/v1\n'+JSON.stringify(terminal));
  assert.equal(await c.vm2FailedBeforePeerTerminalSha256(terminal),await c.vm2FailedBeforePeerTerminalSha256(reorder(terminal)));
  assert.notEqual(await c.vm2FailedBeforePeerTerminalSha256({...terminal,proofCursorSha256:d}),await c.vm2FailedBeforePeerTerminalSha256(terminal));
  for(const malformed of [{...terminal,proofCursorSha256:'z'.repeat(64)},{...terminal,peerReady:true},{...terminal,connectionGeneration:0}]) assert.equal(c.readVm2FailedBeforePeerTerminal(malformed),null);
});
test('old v2 canonical bytes and hash remain identical',async()=>{
 const v2={version:2,operationId:next,kind:'start',policyRevision:1,binding,priorGeneration:0,priorChallengeExpiresAtMs:0,issuedAtMs:1203,expiresAtMs:1303};
 assert.equal(c.canonicalVm2LaunchIntent(v2),'mcp-vm2-launch-intent/v2\n'+JSON.stringify(v2));
 assert.equal(c.canonicalVm2NativeLaunchIntent(v2),c.canonicalVm2LaunchIntent(v2));
 assert.equal(await c.vm2NativeLaunchIntentSha256(v2),await c.vm2LaunchIntentSha256(v2));
 assert.equal(c.readVm2RecoveryLaunchIntent(v2),null);
});
