import {constants} from "node:fs";
import {open,readFile,readdir,readlink} from "node:fs/promises";
import {checkPreparerFence,parseSealedPlan,SEALED_INPUT} from "./preparer-contract.mjs";
import {createHash} from "node:crypto";

// Stable installed controller code. The sealed package is parsed, never imported.
try{
  if(process.argv.length!==2||process.platform!=="linux")throw Error();
  let inheritedSocket=false;
  for(const fd of await readdir("/proc/self/fd")){
    try{if((await readlink("/proc/self/fd/"+fd)).startsWith("socket:"))inheritedSocket=true;}
    catch(e){if(e?.code!=="ENOENT")throw e;}
  }
  checkPreparerFence({uid:process.getuid(),status:await readFile("/proc/self/status","utf8"),
    mounts:await readFile("/proc/self/mountinfo","utf8"),inheritedSocket});
  // A harmless world-readable witness exists in the isolated CI runner only.
  // Never read its contents and never open a real authority credential.
  try{
    const witness=await open("/etc/mcp-vm2-release-authority/runner-fixture",constants.O_RDONLY|constants.O_NOFOLLOW);
    await witness.close();
    throw Error("Authority witness is reachable.");
  }catch(e){if(!["ENOENT","EACCES","EPERM"].includes(e?.code))throw e;}
  const fd=await open(SEALED_INPUT+"/plan.json",constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let raw;
  try{
    const i=await fd.stat();
    if(!i.isFile()||i.uid!==0||i.gid!==0||i.nlink!==1||i.size<1||i.size>512||(i.mode&0o7022)!==0)throw Error();
    const b=Buffer.alloc(513);
    const {bytesRead}=await fd.read(b,0,b.length,0);
    if(bytesRead!==i.size)throw Error();
    raw=new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,bytesRead));
  } finally { await fd.close(); }
  const p=parseSealedPlan(raw);
  // Hash only: do not run tar or spawn any child inside this fenced unit.
  // Archive shape and unit pins stay with the separate package verifier.
  const archive=await open(SEALED_INPUT+"/archive.tar.gz",constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const before=await archive.stat();
    if(!before.isFile()||before.uid!==0||before.gid!==0||before.nlink!==1||
       before.size<1||before.size>64*1024*1024||(before.mode&0o7022)!==0)throw Error();
    const digest=createHash("sha256");
    const b=Buffer.alloc(65536);
    let total=0;
    while(total<before.size){
      const {bytesRead}=await archive.read(b,0,Math.min(b.length,before.size-total),total);
      if(bytesRead<1)throw Error();
      total+=bytesRead;
      digest.update(b.subarray(0,bytesRead));
    }
    const after=await archive.stat();
    if(total!==before.size||after.size!==before.size||after.ctimeMs!==before.ctimeMs||
       after.mtimeMs!==before.mtimeMs||after.mode!==before.mode||after.nlink!==before.nlink||
       after.uid!==before.uid||after.gid!==before.gid)throw Error();
    if(digest.digest("hex")!==p.artifactSha256)process.exitCode=47;
  }finally{await archive.close();}
}catch{process.exitCode=1;}
