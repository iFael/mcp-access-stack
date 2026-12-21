import {createHash} from "node:crypto";
import {lstat,readdir,rm} from "node:fs/promises";
import {basename,isAbsolute,normalize} from "node:path";
import {createFixedInboxHandoff} from "./fixed-inbox-handoff.mjs";
import {runQualificationPipe} from "./qualification-pipe.mjs";
import {connectStaticInboxFixture,FIXED_INBOX} from "./static-inbox-systemd.mjs";

const branch="validation/vm1-qualification-pipe";
const lock="/run/mcp-vm1-controller-ci.lock";
const unitSha256="3597be0000c0678300709b33254af8b9f85644432e62e260b2717bc4d7b10e61";
const workerSha256="24ea291306366917ea279891442a3ff1fc4caa76956430680dbde13e8e95a15a";
const sha=/^[a-f0-9]{64}$/u;
const locked=s=>s.isDirectory()&&s.uid===0n&&s.gid===0n&&(s.mode&0o7777n)===0o700n;
const identityOf=s=>s.dev.toString()+":"+s.ino.toString();

try {
  const [artifactPath,artifactSha256,operationId]=process.argv.slice(2);
  const sourceCommitSha=process.env.EXPECTED_HEAD_SHA;
  if(process.env.GITHUB_HEAD_REF!==branch||process.argv.length!==5||
     !isAbsolute(artifactPath)||normalize(artifactPath)!==artifactPath||
     basename(artifactPath)!=="vm1-qualification-fixture.tar.gz"||
     !sha.test(artifactSha256)||!/^[a-f0-9]{40}$/u.test(sourceCommitSha??"")||
     !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(operationId??""))throw Error();
  const verifyUnit=await connectStaticInboxFixture({unitSha256,workerSha256});
  const planSha256=createHash("sha256").update(
    [branch,operationId,sourceCommitSha,artifactSha256].join("\n")).digest("hex");
  const identity=Object.freeze({operationId,planSha256,sourceCommitSha,artifactSha256});
  const held=await lstat(lock,{bigint:true}), inbox=await lstat(FIXED_INBOX,{bigint:true});
  if(!locked(held)||!locked(inbox)||(await readdir(FIXED_INBOX)).length!==0)throw Error();
  const assertLease=async()=>{
    const l=await lstat(lock,{bigint:true}), i=await lstat(FIXED_INBOX,{bigint:true});
    return locked(l)&&locked(i)&&identityOf(l)===identityOf(held)&&identityOf(i)===identityOf(inbox);
  };
  const session=createFixedInboxHandoff({assertLease,verifyUnit,
    // Consume only for this proof. No runtime prepare, pause or install.
    prepareVerified:async ({candidatePath})=>{
      const entries=await readdir(FIXED_INBOX);
      if(candidatePath!==FIXED_INBOX+"/candidate"||entries.length!==1||entries[0]!=="candidate"||
         !await assertLease())throw Error();
      await rm(candidatePath,{recursive:true,force:false});
      if((await readdir(FIXED_INBOX)).length!==0||!await assertLease())throw Error();
    }});
  const options=Object.freeze({artifactPath,inboxRoot:FIXED_INBOX,expectedSourceCommit:sourceCommitSha,
    expectedArtifactSha256:artifactSha256});
  process.exitCode=await runQualificationPipe({input:process.stdin,output:process.stdout,session,options,identity});
} catch {
  console.error("VM1_DISPOSABLE_PIPE_WORKER_UNCONFIRMED");
  process.exitCode=1;
}
