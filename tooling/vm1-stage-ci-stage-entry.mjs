import {constants} from "node:fs";
import {open, readFile, readlink, readdir, lstat} from "node:fs/promises";
import {checkStageFence,assertEmpty,OUTPUT} from "./stage-fence.mjs";
import {parseSealedPlan,SEALED_INPUT} from "./preparer-contract.mjs";
import {stageUnprivileged} from "./unprivileged-stager.mjs";

const denied=new Set(["ENOENT","EACCES","EPERM","EROFS","ENOTDIR"]);
async function mustNotOpen(target, flags){
  try{
    const fd=await open(target,flags|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    await fd.close();
  }catch(e){ if(denied.has(e?.code))return; throw e; }
  throw Error("Protected CI witness was accessible.");
}

async function checkSystemdTree(root){
  let dir;
  try{dir=await lstat(root);}
  catch(e){if(e?.code==="ENOENT")return;throw e;}
  if(!dir.isDirectory()||dir.uid!==0||dir.gid!==0||(dir.mode&0o022)!==0)
    throw Error("Unexpected systemd runtime directory.");
  const children=await readdir(root);
  if(children.length===0)return;
  if(children.length!==1||children[0]!=="incoming")
    throw Error("Systemd manager path was visible.");
  const path=root+"/incoming";
  const incoming=await lstat(path);
  if(!incoming.isDirectory()||incoming.uid!==0||incoming.gid!==0||(incoming.mode&0o7077)!==0)
    throw Error("Unexpected systemd incoming directory.");
  try{await readdir(path);}
  catch(e){if(e?.code==="EACCES"||e?.code==="EPERM")return;throw e;}
  throw Error("Systemd incoming directory was accessible.");
}

async function sealedPlan(){
  const fd=await open(SEALED_INPUT+"/plan.json",constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=await fd.stat();
    if(!s.isFile()||s.uid!==0||s.gid!==0||s.nlink!==1||s.size<1||s.size>512||(s.mode&0o7022)!==0)
      throw Error("Untrusted stage plan.");
    const b=Buffer.alloc(513);
    const {bytesRead}=await fd.read(b,0,b.length,0);
    if(bytesRead!==s.size)throw Error("Stage plan changed.");
    return parseSealedPlan(new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,bytesRead)));
  }finally{await fd.close();}
}

let phase=61;
try{
  if(process.platform!=="linux" || process.argv.length!==2 || process.versions.node.split(".")[0]!=="26")
    throw Error("Invalid stage launch.");
  phase=62;
  let inheritedSocket=false;
  for(const fd of await readdir("/proc/self/fd")){
    try{if((await readlink("/proc/self/fd/"+fd)).startsWith("socket:"))inheritedSocket=true;}
    catch(e){if(e?.code!=="ENOENT")throw e;}
  }
  checkStageFence({uid:process.getuid(),status:await readFile("/proc/self/status","utf8"),
    mounts:await readFile("/proc/self/mountinfo","utf8"),inheritedSocket});
  // CI creates harmless witnesses; there are no real credential paths in probes.
  phase=66;
  await mustNotOpen("/etc/mcp-vm2-release-authority/runner-fixture",constants.O_RDONLY);
  await checkSystemdTree("/run/systemd");
  await checkSystemdTree("/var/run/systemd");
  await mustNotOpen("/run/systemd/system/mcp-vm1-stage-write-witness",constants.O_WRONLY);
  await mustNotOpen("/etc/systemd/system/mcp-vm1-stage-write-witness",constants.O_WRONLY);
  phase=67;
  assertEmpty(await readdir(OUTPUT));
  phase=68;
  const plan=await sealedPlan();
  const archive=SEALED_INPUT+"/archive.tar.gz";
  const info=await lstat(archive);
  if(!info.isFile()||info.uid!==0||info.gid!==0||info.nlink!==1||info.size<1||
     info.size>64*1024*1024||(info.mode&0o7022)!==0)throw Error("Untrusted stage package.");
  phase=69;
  const result=await stageUnprivileged({archive,inbox:OUTPUT,plan:{...plan}});
  phase=70;
  const proof=await open(OUTPUT+"/receipt.json",constants.O_WRONLY|constants.O_CREAT|
                         constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{await proof.writeFile(JSON.stringify(result)+"\n");await proof.sync();}
  finally{await proof.close();}
  const dir=await open(OUTPUT,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{await dir.sync();}finally{await dir.close();}
}catch(e) {
  const fence=e?.stageCode;
  process.exitCode=phase===62 && ([62,63,64,65].includes(fence) || (Number.isInteger(fence) && fence>=71 && fence<=82)) ? fence : phase;
}
