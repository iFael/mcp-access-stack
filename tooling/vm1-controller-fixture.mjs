import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rmdir } from "node:fs/promises";
import path from "node:path";
const suffix = "services/oracle-release-orchestrator/dist";
const entries = ["server.js","oracle-channel-connector-server.js"];
const benign = 'module.exports = Object.freeze({ kind: "vm1-ci-benign-fixture" });\n';
const proof = () => JSON.stringify({schema:"vm1-disposable-fixture-v1", entries:entries.map(name=>({name,body:benign}))});
export const fixtureDigest = () => createHash("sha256").update(proof()).digest("hex");
const refused = () => { throw new Error("Disposable candidate fixture identity was not verified."); };

export function makeFixtureCapabilities({fixture,work,owner}) {
  const lockPath = path.join(work,"vm1-controller.lock");
  let ownerLease;
  const stamp = i => [i.dev,i.ino,i.ctimeNs,i.mode,i.uid,i.gid,i.nlink,i.size].map(String).join(":");
  async function assertLease(lease) {
    if (ownerLease !== lease || stamp(await lstat(lockPath,{bigint:true})) !== lease.stamp) return refused();
  }
  async function snapshot() {
    const dirs=[fixture,...suffix.split("/").map((_,i)=>path.join(fixture,...suffix.split("/").slice(0,i+1)))];
    const values=[];
    for(const name of dirs) {
      const st=await lstat(name,{bigint:true});
      if (!st.isDirectory() || st.isSymbolicLink() || Number(st.uid)!==owner.uid ||
          Number(st.gid)!==owner.gid || (Number(st.mode)&0o7022)!==0) return refused();
      values.push(stamp(st));
    }
    for(const name of entries) {
      const f=path.join(fixture,suffix,name), st=await lstat(f,{bigint:true});
      if(!st.isFile() || st.isSymbolicLink() || st.nlink!==1n || Number(st.uid)!==owner.uid ||
         Number(st.gid)!==owner.gid || (Number(st.mode)&0o7022)!==0 ||
         Number(st.size)!==Buffer.byteLength(benign) || await readFile(f,"utf8")!==benign ||
         stamp(await lstat(f,{bigint:true}))!==stamp(st)) return refused();
      values.push(stamp(st));
    }
    return values.join("|");
  }
  return {
    async acquire(request) {
      if(request.candidatePath!==fixture || request.artifactSha256!==fixtureDigest()) return refused();
      try { await mkdir(lockPath,{mode:0o700}); }
      catch(e){ if(e?.code==="EEXIST") return null; throw e; }
      const st=await lstat(lockPath,{bigint:true});
      ownerLease=Object.freeze({stamp:stamp(st)});
      return ownerLease;
    },
    async stageReadOnly(lease,request){
      await assertLease(lease);
      // The outer runner installs the exact stock bind-read-only mount unit
      // with only the retention setting changed. The worker proves the mount.
      return Object.freeze({readOnly:true, sourceCommit:request.sourceCommit, artifactSha256:fixtureDigest(), stamp:await snapshot()});
    },
    async sameReadOnlyStage(lease,stage,request){
      try{
        await assertLease(lease);
        return stage.artifactSha256===request.artifactSha256 && stage.sourceCommit===request.sourceCommit &&
          stage.stamp===await snapshot();
      }catch{return false;}
    },
    async removeOwnedStage(lease,stage){
      await assertLease(lease);
      if(stage.stamp!==await snapshot()) return refused();
      // The outer shell owns cleanup of actual files and the mount.
    },
    async release(lease){
      await assertLease(lease);
      await rmdir(lockPath);
      ownerLease=undefined;
    },
  };
}

