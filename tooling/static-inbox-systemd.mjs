import {connectDisposableSystemd} from "./vm1-systemd-bridge.mjs";

export const FIXED_INBOX="/var/lib/mcp-v3-oracle-candidate-smoke-inbox";
const hash=/^[a-f0-9]{64}$/u;
const invocation=/^(?!0{32}$)[a-f0-9]{32}$/u;
const idle=s=>s.activeState==="inactive"&&s.mainPid===0&&s.jobId===0;
const refuse=()=>{throw new Error("Static inbox systemd qualification was not confirmed.");};

export function makeStaticInboxVerifier({system,unitSha256,workerSha256}){
  if(!hash.test(unitSha256??"")||!hash.test(workerSha256??""))return refuse();
  const pinned=s=>s.loaded&&s.noDropIns&&!s.needsReload&&s.remainAfterExit&&
    s.serviceType==="oneshot"&&s.unitSha256===unitSha256&&s.workerSha256===workerSha256;
  let used=false;
  return async input=>{
    if(used||input.candidatePath!==FIXED_INBOX+"/candidate"||
        !/^[a-f0-9]{40}$/u.test(input.sourceCommitSha??"")||
        !hash.test(input.artifactSha256??"")||!hash.test(input.stageFingerprint??""))return refuse();
    used=true;
    const before=await system.observe();
    if(!pinned(before)||!idle(before))return refuse();
    let status;
    try {
      let startSucceeded=false;
      try{await system.startAndWait();startSucceeded=true;}catch{/* require exact PID 1 readback */}
      const after=await system.observe();
      if(!pinned(after)||after.mainPid!==0||after.jobId!==0||after.execMainCode!==1||
          !invocation.test(after.invocationId)||after.invocationId===before.invocationId)return refuse();
      if(startSucceeded&&after.activeState==="active"&&after.subState==="exited"&&
          after.result==="success"&&after.execMainStatus===0)status="passed";
      else if(!startSucceeded&&after.activeState==="failed"&&after.result==="exit-code"&&
          after.execMainStatus===47)status="rejected";
      else return refuse();
    } finally {
      await system.stopAndWait();
      const stopped=await system.observe();
      if(!pinned(stopped)||!idle(stopped))return refuse();
    }
    return Object.freeze({status,cleanupConfirmed:true,sourceCommit:input.sourceCommitSha,
      artifactSha256:input.artifactSha256,stageFingerprint:input.stageFingerprint});
  };
}

// Only usable in the disposable Linux PR runner. The fixed verified unit
// asks PID 1 to bind the inbox read-only; this adapter never mounts anything.
export async function connectStaticInboxFixture(pins){
  return makeStaticInboxVerifier({...pins,system:await connectDisposableSystemd({qualificationRoot:true})});
}
