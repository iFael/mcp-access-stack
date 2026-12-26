import {lstat, realpath} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {privateTarRunner} from "./stage-tar.mjs";
import {stageOracleRuntimeForFixedInbox} from "./qualified-runtime-files.mjs";

// Internal staging capability, not a CLI/IPC endpoint. The trusted launcher
// supplies the input mount and private write area, never the submitted plan.
export async function stageUnprivileged(input) {
  if (process.platform !== "linux" || typeof process.geteuid !== "function" ||
      typeof process.getegid !== "function") throw Error("Linux stage identity is unavailable.");
  const uid=process.geteuid(), gid=process.getegid();
  if (uid<=0 || gid<=0 || uid!==process.getuid() || gid!==process.getgid() ||
      process.getgroups().includes(0)) throw Error("Stage requires an unprivileged identity.");
  if (!exactKeys(input,["archive","inbox","plan"]) ||
      !exactKeys(input.plan,["sourceCommit","artifactSha256"]) ||
      typeof input.plan.sourceCommit!=="string" || !/^[0-9a-f]{40}$/u.test(input.plan.sourceCommit) ||
      typeof input.plan.artifactSha256!=="string" || !/^[0-9a-f]{64}$/u.test(input.plan.artifactSha256)) {
    throw Error("Stage input is invalid.");
  }
  const {archive,inbox,plan}=input;
  for(const file of [archive,inbox]){
    if(typeof file!=="string" || !path.isAbsolute(file) || path.normalize(file)!==file ||
        await realpath(file)!==file) throw Error("Stage paths are not canonical.");
  }
  const source=await lstat(archive);
  const dir=await lstat(inbox);
  if(!source.isFile() || source.nlink!==1 || (source.mode&0o7022)!==0 ||
     !dir.isDirectory() || dir.uid!==uid || dir.gid!==gid || (dir.mode&0o7777)!==0o700 ||
     archive===inbox || archive.startsWith(inbox+"/")) throw Error("Stage inputs are not isolated.");
  const staged=await stageOracleRuntimeForFixedInbox({
    artifactPath:archive, inboxRoot:inbox, expectedOwner:{uid,gid}, tarRunner:privateTarRunner(inbox),
    expectedSourceCommit:plan.sourceCommit, expectedArtifactSha256:plan.artifactSha256,
  });
  // The worker does not return a path, a permission, or an approval decision.
  return Object.freeze({status:"staged",sourceCommit:staged.sourceCommit,
    artifactSha256:staged.artifactSha256,stageFingerprint:staged.stageFingerprint});
}

function exactKeys(value,keys) {
  return value!==null && typeof value==="object" && Object.getPrototypeOf(value)===Object.prototype &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}
