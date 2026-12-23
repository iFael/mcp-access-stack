import assert from "node:assert/strict";
import {test} from "node:test";
import {readVm2StageReceiptLines} from "./vm2-stage-receipt-lines.mjs";

// Real successful protected stage 51385270870, five exact output records.
const input={locator:{runId:"51348315889",artifactId:"17669413973",activeDeploymentId:"f2c23650-9cb4-4499-8940-ab6516082516",activeVersionId:"5ab857c0-1064-4f17-83d9-6ec8451aae9c"},stageOperationId:"fe848907-b581-4f4e-af9a-a59f2cc1698c",candidate:"496703d9-aab5-4bd3-9663-7513bcc4d10f",witnessSha256:"f69dd1635a958a1f0d616369af4384df21adff4789d87e4622f8595b346765a3",recovery:true};
const lines=[
 "stage\tResolve Cloudflare CAS pins (read-only)\t2026-12-23T16:45:10.5435547Z EDGE_CAS_STAGE_PINNED_ACTIVE deployment_id=f2c23650-9cb4-4499-8940-ab6516082516 version_id=5ab857c0-1064-4f17-83d9-6ec8451aae9c source=input",
 "stage\tUpload tagged CAS Worker candidate without moving traffic\t2026-12-23T16:46:02.6025250Z EDGE_CAS_STAGE_VM2_RECOVERY_WITNESS_VERIFIED operation_id=fe848907-b581-4f4e-af9a-a59f2cc1698c signer_run_id=51348315889 signed_artifact_id=17669413973 witness_sha256=f69dd1635a958a1f0d616369af4384df21adff4789d87e4622f8595b346765a3",
 "stage\tVerify immutable version and unchanged active 100-percent deployment\t2026-12-23T16:46:12.2924810Z EDGE_CAS_STAGE_VM2_BINDINGS_VERIFIED lane=recovery-placement version_id=496703d9-aab5-4bd3-9663-7513bcc4d10f",
 "stage\tVerify immutable version and unchanged active 100-percent deployment\t2026-12-23T16:46:29.8173412Z EDGE_CAS_STAGE_OPERATION_TAG_VERIFIED tag=mcp-edge-stage-fe848907-b581-4f4e-af9a-a59f2cc1698c version_id=496703d9-aab5-4bd3-9663-7513bcc4d10f",
 "stage\tVerify immutable version and unchanged active 100-percent deployment\t2026-12-23T16:46:29.8179102Z EDGE_CAS_STAGE_UPLOADED_NO_TRAFFIC version_id=496703d9-aab5-4bd3-9663-7513bcc4d10f",
];
const log=lines.join("\n");
const exactPayloadOrder=[1,2,4,3,0].map(i=>lines[i].split("Z ")[1]);
test("actual protected recovery stage receipt and ordinary native rotation exact input pins",()=>{
 assert.deepEqual(readVm2StageReceiptLines(log,input),exactPayloadOrder);
 const native=s=>s.replace("VM2_RECOVERY_WITNESS_VERIFIED","VM2_ROTATION_WITNESS_VERIFIED").replace("lane=recovery-placement","lane=native rotation=true");
 assert.deepEqual(readVm2StageReceiptLines(native(log),{...input,recovery:false}),exactPayloadOrder.map(native));
 // Shell command echo isn't a receipt, even if it embeds an exact marker.
 const echo=lines[0].replace("Z EDGE_",'Z \x1b[36;1mecho "EDGE_')+'"\x1b[0m';
 assert.deepEqual(readVm2StageReceiptLines(log+"\n"+echo,input),exactPayloadOrder);
 assert.deepEqual(readVm2StageReceiptLines(lines.join("\r\n"),input),exactPayloadOrder);
});
test("rejects missing source/input, duplicate, wrong step/job, malformed prefix, and altered output",()=>{
 for(const bad of [
  log.replace(" source=input",""),
  log.replace(" source=input"," source=cloudflare"),
  log.replace(" source=input"," source=input "),
  log+"\n"+lines[0],
  log+"\n"+lines[0].replace("source=input","source=cloudflare"),
  log+"\n"+lines[0].replace("stage\t","preflight\t"),
  log.replace("stage\tResolve","other\tResolve"),
  log.replace("Resolve Cloudflare CAS pins (read-only)","unexpected step"),
  log.replace("2026-12-23T16:45:10.5435547Z","not-a-timestamp"),
  log.replace(lines[0],lines[0].split("Z ")[1]),
  log.replace("lane=recovery-placement","lane=preserve"),
  log.replace(input.witnessSha256,"0".repeat(64)),
  lines.slice(1).join("\n"),
 ])assert.throws(()=>readVm2StageReceiptLines(bad,input),/EDGE_VM2_ROTATION_WITNESS_UNVERIFIED/);
});

test("reviewed historical stage accepts the exact official aggregate job receipts only", () => {
 // These are the sanitized marker rows from the actual 0_stage.txt entry of run 51385270870.
 const timestamps=["16:45:10.5435574","16:46:02.6025296","16:46:12.2924813","16:46:29.8173489","16:46:29.8179115"];
 const rows=lines.map((line,i)=>"2026-12-23T"+timestamps[i]+"Z "+line.split("Z ")[1]);
 const aggregate=rows.join("\n")+"\n";
 const reviewed={...input,stageRunId:"51385270870",locator:{...input.locator,sourceCommit:"f70276023081a64cb43b8b7e1f8ac6d4dfaef4e5"}};
 const cliLog=rows.map(row=>"stage\tUNKNOWN STEP\t"+row).join("\n");
 assert.throws(()=>readVm2StageReceiptLines(cliLog,input),/EDGE_VM2_ROTATION_WITNESS_UNVERIFIED/);
 assert.deepEqual(readVm2StageReceiptLines(aggregate,reviewed,{reviewedJobLog:true}),exactPayloadOrder);
 for (const bad of [
  aggregate.replace(timestamps[0],"16:45:10.5435575"),aggregate+rows[0]+"\n",
  aggregate.replace("source=input","source=cloudflare"),rows.slice(1).join("\n"),cliLog,
 ]) assert.throws(()=>readVm2StageReceiptLines(bad,reviewed,{reviewedJobLog:true}),/EDGE_VM2_ROTATION_WITNESS_UNVERIFIED/);
 for (const bad of [
  {...reviewed,recovery:false},{...reviewed,stageRunId:"51385270871"},
  {...reviewed,locator:{...reviewed.locator,sourceCommit:"0".repeat(40)}},
 ]) assert.throws(()=>readVm2StageReceiptLines(aggregate,bad,{reviewedJobLog:true}),/EDGE_VM2_ROTATION_WITNESS_UNVERIFIED/);
});
