import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const SPOOL="/var/lib/mcp-v3-oracle-candidate-qualification";
const INBOX="/var/lib/mcp-v3-oracle-candidate-smoke-inbox/candidate";
const requiredFlags=["ro","nosuid","nodev","noexec"];
const refuse=(reason)=>{throw new Error("Qualification bind refused: "+reason);};

export function parseQualificationMount(text) {
  if (typeof text !== "string" || Buffer.byteLength(text)>2*1024*1024) return refuse("mountinfo unavailable");
  const matching=[];
  for(const line of text.split("\n")){
    if(!line) continue;
    const separator=line.indexOf(" - ");
    const row=(separator<0?line:line.slice(0,separator)).split(" ");
    if(row[4]!==INBOX && !row[4]?.startsWith(INBOX+"/")) continue;
    if(separator<0 || row.length<6 || !/^[1-9][0-9]*$/u.test(row[0])) return refuse("mountinfo invalid");
    if(row[4]!==INBOX) return refuse("nested mount");
    matching.push({ id:row[0], flags:row[5].split(",") });
  }
  if(matching.length>1) return refuse("mount shadowed");
  return matching[0]??null;
}

function trustedSource(source) {
  return typeof source==="string" && path.normalize(source)===source &&
    path.basename(source)==="candidate" && path.dirname(path.dirname(source))===SPOOL &&
    /^qualification-[A-Za-z0-9]{6}$/u.test(path.basename(path.dirname(source)));
}

export function makeQualificationBind(io) {
  const owned=new WeakSet();
  const readMount=async()=>parseQualificationMount(await io.mountInfo());
  async function check(binding) {
    const mount=await readMount();
    if(mount?.id!==binding.id || !requiredFlags.every(x=>mount.flags.includes(x)) ||
       mount.flags.includes("rw") || await io.identity(INBOX)!==binding.sourceIdentity ||
       await io.identity(binding.source)!==binding.sourceIdentity) return refuse("mount identity changed");
  }
  return Object.freeze({
    async stageReadOnly(source) {
      if(!trustedSource(source) || await readMount() || !(await io.emptyDirectory(INBOX))) return refuse("slot unavailable");
      const sourceIdentity=await io.identity(source), targetBefore=await io.identity(INBOX);
      if(sourceIdentity===targetBefore) return refuse("slot identity conflicted");
      await io.bind(source,INBOX);
      const bound=await readMount();
      if(!bound || await io.identity(INBOX)!==sourceIdentity || await io.identity(source)!==sourceIdentity) {
        return refuse("bind outcome uncertain");
      }
      await io.remountReadonly(INBOX);
      const proof=Object.freeze({source,targetBefore,sourceIdentity,id:bound.id});
      await check(proof);
      owned.add(proof);
      return proof;
    },
    async confirm(binding) {
      if(!owned.has(binding)) return refuse("bind not owned");
      await check(binding);
      return true;
    },
    async remove(binding) {
      if(!owned.has(binding) || await io.confirmStopped()!==true) return refuse("unit stop not verified");
      await check(binding);
      await io.unmount(INBOX);
      if(await readMount() || await io.identity(INBOX)!==binding.targetBefore ||
          !(await io.emptyDirectory(INBOX))) return refuse("cleanup outcome uncertain");
      owned.delete(binding);
    },
  });
}

// Trusted controller only. The callback reads trusted PID1 state under the
// maintenance lock; it must not accept data from candidate or build code.
export function connectQualificationBind(confirmStopped) {
  if(process.platform!=="linux" || process.geteuid?.()!==0 || typeof confirmStopped!=="function"){
    return refuse("trusted Linux controller required");
  }
  async function identity(name) {
    const parts=name.slice(1).split("/");
    let current="/", st;
    for(const part of parts) {
      current=path.join(current,part);
      st=await lstat(current,{bigint:true});
      if(!st.isDirectory() || st.isSymbolicLink() || st.uid!==0n || st.gid!==0n || (st.mode&0o7022n)!==0n) {
        return refuse("directory not trusted");
      }
    }
    return st.dev.toString()+":"+st.ino.toString();
  }
  async function run(command,args) {
    try {
      await exec(command,args,{timeout:8000,maxBuffer:4096,cwd:"/",
        env:{PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C"}});
    } catch { return refuse("mount command outcome uncertain"); }
  }
  return makeQualificationBind({
    mountInfo:()=>readFile("/proc/self/mountinfo","utf8"), identity,
    emptyDirectory:async p=>(await readdir(p)).length===0,
    bind:(source,target)=>run("/usr/bin/mount",["--bind","--",source,target]),
    remountReadonly:target=>run("/usr/bin/mount",["-o","remount,bind,ro,nosuid,nodev,noexec","--",target]),
    unmount:target=>run("/usr/bin/umount",["--",target]),
    confirmStopped,
  });
}

