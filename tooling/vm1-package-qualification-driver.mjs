import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { connectDisposableSystemd } from "./vm1-systemd-bridge.mjs";
import { connectQualificationBind } from "./qualification-bind.mjs";
import { makeArtifactQualificationController } from "./qualification-controller.mjs";

const spool="/var/lib/mcp-v3-oracle-candidate-qualification";
const lock="/run/mcp-vm1-controller-ci.lock";
const match=/^[a-f0-9]{64}$/u, invocation=/^[a-f0-9]{32}$/u;
const hash=b=>createHash("sha256").update(b).digest("hex");
const idle=s=>s.activeState==="inactive"&&s.mainPid===0&&s.jobId===0;
const locked=s=>s.isDirectory()&&!s.isSymbolicLink()&&s.uid===0n&&s.gid===0n&&(s.mode&0o7777n)===0o700n;
const sameState=(x,y)=>x.dev===y.dev&&x.ino===y.ino;
try {
  if (process.env.GITHUB_HEAD_REF !== "validation/vm1-package-qualification") throw new Error();
  const system=await connectDisposableSystemd({qualificationRoot:true});
  const [artifactPath,artifactSha256,unitSha256,workerSha256]=process.argv.slice(2);
  const sourceCommitSha=process.env.EXPECTED_HEAD_SHA;
  if(process.argv.length!==6 || !path.isAbsolute(artifactPath) ||
     path.basename(artifactPath)!=="vm1-qualification-fixture.tar.gz" ||
     ![artifactSha256,unitSha256,workerSha256].every(x=>match.test(x??"")))throw new Error();
  const held=await lstat(lock,{bigint:true}), spoolBefore=await lstat(spool,{bigint:true});
  if(!locked(held)||!locked(spoolBefore)||(await readdir(spool)).length!==0) throw new Error();
  const unitOk=s=>s.loaded&&s.noDropIns&&!s.needsReload&&s.remainAfterExit&&
    s.serviceType==="oneshot"&&s.unitSha256===unitSha256&&s.workerSha256===workerSha256;
  const binder=connectQualificationBind(async()=>{const s=await system.observe();return unitOk(s)&&idle(s);});
  const operationId=randomUUID();
  const planSha256=hash(JSON.stringify({operationId,sourceCommitSha,artifactSha256,kind:"disposable-fixture-only"}));
  let qualifiedPath;
  const qualify=makeArtifactQualificationController({
    assertLease:async()=>{const current=await lstat(lock,{bigint:true});return locked(current)&&sameState(current,held);},
    bind:binder,
    verify:async input=>{
      const before=await system.observe();
      if(!unitOk(before)||!idle(before)) throw new Error();
      qualifiedPath=input.candidatePath;
      let exited=false;
      try{
        try{await system.startAndWait();}catch{/* require positive PID1 readback below */}
        const after=await system.observe();
        if(!unitOk(after)||after.mainPid!==0||after.jobId!==0||
           !invocation.test(after.invocationId)||/^0{32}$/u.test(after.invocationId)||
           after.invocationId===before.invocationId||after.execMainCode!==1) throw new Error();
        if(after.activeState==="active"&&after.subState==="exited"&&after.result==="success"&&after.execMainStatus===0) exited=true;
        else if(after.activeState!=="failed"||after.result!=="exit-code"||after.execMainStatus!==47) throw new Error();
      }finally{
        await system.stopAndWait();
        const stopped=await system.observe();
        if(!unitOk(stopped)||!idle(stopped)) throw new Error();
      }
      return {status:exited?"passed":"rejected", sourceCommit:input.sourceCommit,
        artifactSha256:input.artifactSha256,stageFingerprint:input.stageFingerprint,cleanupConfirmed:true};
    },
  });
  const out=await qualify({artifactPath,expectedSourceCommit:sourceCommitSha,expectedArtifactSha256:artifactSha256,stageRoot:spool},
    {operationId,planSha256,sourceCommitSha,artifactSha256});
  if(out.status!=="passed"||out.cleanupConfirmed!==true||!qualifiedPath||
     path.dirname(path.dirname(qualifiedPath))!==spool||!match.test(out.stageFingerprint))throw new Error();
  const finalSpool=await lstat(spool,{bigint:true});
  const sibling=path.basename(path.dirname(qualifiedPath));
  const entries=await readdir(spool);
  if(!locked(finalSpool)||!sameState(spoolBefore,finalSpool)||entries.length!==1||entries[0]!==sibling||
      !/^qualification-[A-Za-z0-9]{6}$/u.test(sibling))throw new Error();
  await rm(path.dirname(qualifiedPath),{recursive:true,force:false});
  if((await readdir(spool)).length!==0)throw new Error();
  console.log("VM1_PACKAGED_QUALIFICATION_PROOF: artifact pins, real read-only mount, fresh systemd, confirmed cleanup");
} catch {
  console.error("VM1_PACKAGED_QUALIFICATION_UNCONFIRMED");
  process.exitCode=1;
}
