import path from "node:path";
import {lstat,readFile,realpath} from "node:fs/promises";
import {createQualifiedPointer} from "./qualified-pointer.mjs";
import {createPointerBridge} from "./pointer-bridge.mjs";
import {connectDisposableSystemd} from "./vm1-systemd-bridge.mjs";
import {stageOracleRuntimeForFixedInbox,prepareQualifiedRuntimeFiles} from "./qualified-runtime-files.mjs";

const [root,mode,archive,operationId,planSha256,expectedCurrentSha,sourceCommitSha,artifactSha256]=process.argv.slice(2);
const lock="/run/mcp-vm1-controller-ci.lock";
try{
  if(process.argv.length!==10||process.env.GITHUB_HEAD_REF!=="validation/vm1-pointer-recovery"||
      !["lost-ack","rollback"].includes(mode)||!path.isAbsolute(root)||
      path.basename(root)!=="pointer-recovery"||path.dirname(archive)!==path.dirname(root)||
      path.basename(archive)!=="vm1-qualification-fixture.tar.gz"||
      !/^[a-f0-9]{64}$/u.test(artifactSha256??"")||sourceCommitSha!==process.env.EXPECTED_HEAD_SHA||
      expectedCurrentSha!=="1".repeat(40))throw Error();
  const system=await connectDisposableSystemd({qualificationRoot:true});
  const same=(a,b)=>b.isDirectory()&&a.dev===b.dev&&a.ino===b.ino&&b.uid===0n&&b.gid===0n&&(b.mode&0o7777n)===0o700n;
  const [initial,held]=await Promise.all([lstat(root,{bigint:true}),lstat(lock,{bigint:true})]);
  if (await realpath(root)!==root||!same(initial,initial)||!same(held,held)) throw Error();
  const guard=async ()=>{
    const [unit,now,rootNow]=await Promise.all([system.observe(),lstat(lock,{bigint:true}),lstat(root,{bigint:true})]);
    return same(held,now)&&same(initial,rootNow)&&unit.loaded&&unit.noDropIns&&!unit.needsReload&&
      unit.serviceType==="oneshot"&&unit.remainAfterExit&&unit.activeState==="inactive"&&
      unit.mainPid===0&&unit.jobId===0&&
      unit.unitSha256==="3597be0000c0678300709b33254af8b9f85644432e62e260b2717bc4d7b10e61"&&
      unit.workerSha256==="24ea291306366917ea279891442a3ff1fc4caa76956430680dbde13e8e95a15a";
  };
  if(!await guard())throw Error();
  const scope=Object.freeze({operationId,planSha256,expectedCurrentSha,sourceCommitSha,artifactSha256});
  const pipe=createPointerBridge(process.stdin,process.stdout,scope);
  const releases=path.join(root,"releases");
  const options=Object.freeze({artifactPath:archive,inboxRoot:path.join(root,"inbox"),
    expectedSourceCommit:sourceCommitSha,expectedArtifactSha256:artifactSha256});
  let stage;
  const p=createQualifiedPointer({root,...pipe,assertUnitsReady:guard,verifyRelease:async input=>{
    if(input.role==="previous")return (await readFile(path.join(input.releasePath,"fixture"),"utf8"))==="trusted previous fixture\n";
    if(!stage||input.role!=="candidate")return false;
    const out=await prepareQualifiedRuntimeFiles({options,stage,releases,assertLease:guard});
    return out.created===false&&out.releasePath===input.releasePath;
  }});
  if(mode==="lost-ack"){
    stage=await stageOracleRuntimeForFixedInbox(options);
    const receipt=await prepareQualifiedRuntimeFiles({options,stage,releases,assertLease:guard});
    const result=await p.switchPrepared(scope,receipt);
    if(result.status!=="switched"||!await guard())throw Error();
    // Intentionally do not acknowledge the switch. Python must reconcile.
    process.exit(91);
  }
  const result=await p.rollback(scope);
  if(!await guard())throw Error();
  await pipe.finish(result.status);
}catch{process.exit(1);}
