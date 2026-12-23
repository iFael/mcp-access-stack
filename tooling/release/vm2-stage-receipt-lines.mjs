// GitHub CLI --log records are job<TAB>step<TAB>RFC3339 UTC timestamp<SPACE>payload.
// Accept only real complete output from these pinned workflow steps. The
// timestamp is formatting, not authority; the caller authenticates the run.
const prefix=/^([^\t\r\n]+)\t([^\t\r\n]+)\t[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z (.*)$/u;
const jobPrefix=/^(2026-12-23T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{7}Z) (.*)$/u;
const verifyStep="Verify immutable version and unchanged active 100-percent deployment";
const deny=()=>{throw new Error("EDGE_VM2_ROTATION_WITNESS_UNVERIFIED");};

// The reviewed job archive lacks step log files. These timestamps bind each
// marker to its reviewed position in the exact, separately pinned job member.
const reviewedTimestamps=[
  "2026-12-23T16:46:02.6025296Z", "2026-12-23T16:46:12.2924813Z",
  "2026-12-23T16:46:29.8179115Z", "2026-12-23T16:46:29.8173489Z",
  "2026-12-23T16:45:10.5435574Z",
];

export function readVm2StageReceiptLines(log,{locator,stageOperationId,candidate,witnessSha256,recovery=false,stageRunId},
  {reviewedJobLog=false}={}){
  if(reviewedJobLog&&(!recovery||stageRunId!=="51385270870"||
    locator.sourceCommit!=="f70276023081a64cb43b8b7e1f8ac6d4dfaef4e5")) deny();
  const expected=[
    ["Upload tagged CAS Worker candidate without moving traffic",
      (recovery?"EDGE_CAS_STAGE_VM2_RECOVERY_WITNESS_VERIFIED":"EDGE_CAS_STAGE_VM2_ROTATION_WITNESS_VERIFIED")+" operation_id="+stageOperationId+" signer_run_id="+locator.runId+
      " signed_artifact_id="+locator.artifactId+" witness_sha256="+witnessSha256],
    [verifyStep,"EDGE_CAS_STAGE_VM2_BINDINGS_VERIFIED lane="+(recovery?"recovery-placement":"native rotation=true")+" version_id="+candidate],
    [verifyStep,"EDGE_CAS_STAGE_UPLOADED_NO_TRAFFIC version_id="+candidate],
    [verifyStep,"EDGE_CAS_STAGE_OPERATION_TAG_VERIFIED tag=mcp-edge-stage-"+stageOperationId+" version_id="+candidate],
    // Both native rotation and recovery placement require explicit CAS inputs.
    ["Resolve Cloudflare CAS pins (read-only)","EDGE_CAS_STAGE_PINNED_ACTIVE deployment_id="+locator.activeDeploymentId+" version_id="+locator.activeVersionId+" source=input"],
  ];
  if(typeof log!=="string"||log.length>8*1024*1024) deny();
  const records=log.split(/\r?\n/u).flatMap(line=>{
    if(reviewedJobLog){
      const match=jobPrefix.exec(line);
      return match?[{time:match[1],payload:match[2]}]:[];
    }
    const match=prefix.exec(line);
    return match?[{job:match[1],step:match[2],payload:match[3]}]:[];
  });
  return expected.map(([step,receipt],index)=>{
    const marker=receipt.split(" ")[0];
    const observed=records.filter(r=>r.payload===marker||r.payload.startsWith(marker+" "));
    if(observed.length!==1||observed[0].payload!==receipt) deny();
    if(reviewedJobLog?observed[0].time!==reviewedTimestamps[index]:
      observed[0].job!=="stage"||observed[0].step!==step) deny();
    return observed[0].payload;
  });
}
