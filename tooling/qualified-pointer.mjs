import path from "node:path";
import { randomBytes } from "node:crypto";
import { lstat, open, readlink, realpath, rename, symlink, unlink } from "node:fs/promises";

const gitSha=/^[0-9a-f]{40}$/u, sha=/^[0-9a-f]{64}$/u;
const operation=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const fields=["operationId","planSha256","expectedCurrentSha","sourceCommitSha","artifactSha256"];
const refuse=()=>{ throw Error("Qualified runtime pointer operation was not confirmed."); };
function intentOf(plan){
  if(!operation.test(plan?.operationId??"")||!sha.test(plan?.planSha256??"")||
      !gitSha.test(plan?.expectedCurrentSha??"")||!gitSha.test(plan?.sourceCommitSha??"")||
      plan.expectedCurrentSha===plan.sourceCommitSha||!sha.test(plan?.artifactSha256??"")) return refuse();
  return Object.freeze(Object.fromEntries(fields.map(k=>[k,plan[k]])));
}
const same=(a,b)=> b&&Object.keys(b).length===fields.length&&fields.every(k=>a[k]===b[k]);

// Trusted maintenance controller only. No commands, service start, secret
// handling or update to units. The enclosing controller owns the live lock,
// validates pinned/idle units, and provides durable compare-and-set journaling.
export function createQualifiedPointer({root,owner={uid:0,gid:0},assertLease,assertUnitsReady,
  assertAuthorized,verifyRelease,readIntent,recordIntent}){
  if(!path.isAbsolute(root??"")||path.normalize(root)!==root||
      [assertLease,assertUnitsReady,assertAuthorized,verifyRelease,readIntent,recordIntent]
        .some(f=>typeof f!=="function"))return refuse();
  const oid=Number(owner.uid),gid=Number(owner.gid);
  const current=path.join(root,"current"), releases=path.join(root,"releases");
  const target=id=>"releases/"+id;
  const ownedDirectory=s=>s.isDirectory()&&s.uid===oid&&s.gid===gid&&(s.mode&0o7022)===0;
  async function rootCheck(){
    if(await realpath(root)!==root||!ownedDirectory(await lstat(root))||
        !ownedDirectory(await lstat(releases)))return refuse();
  }
  async function pointer(){
    const info=await lstat(current);
    if(!info.isSymbolicLink()||info.uid!==oid||info.gid!==gid)return refuse();
    return readlink(current);
  }
  async function guard(i){
    if(await assertLease(i)!==true||await assertUnitsReady(i)!==true)return refuse();
    await rootCheck();
  }
  async function checkedRelease(id,role,i){
    const dir=path.join(releases,id);
    if(!ownedDirectory(await lstat(dir))||await verifyRelease(Object.freeze({
        releasePath:dir,sourceCommit:id,role,intent:i,
      }))!==true)return refuse();
  }
  async function replace(i,from,to,role,authorized){
    await guard(i);
    if(await pointer()!==target(from))return refuse();
    const pending=path.join(root,".qualified-current-"+randomBytes(12).toString("hex"));
    await symlink(target(to),pending);
    try{
      await guard(i);
      if(!same(i,await readIntent(i.operationId)))return refuse();
      await checkedRelease(to,role,i);
      if(await pointer()!==target(from)||!(await authorized()))return refuse();
      await rename(pending,current);
      const fd=await open(root,"r");
      try{await fd.sync();}finally{await fd.close();}
      if(await pointer()!==target(to))return refuse();
    }finally{
      await unlink(pending).catch(e=>{if(e?.code!=="ENOENT")throw e;});
    }
  }
  return Object.freeze({
    async switchPrepared(plan,receipt){
      const i=intentOf(plan);
      if(receipt?.status!=="files-prepared"||receipt.activation!=="not_requested"||
          receipt.sourceCommit!==i.sourceCommitSha||receipt.artifactSha256!==i.artifactSha256||
          receipt.releasePath!==path.join(releases,i.sourceCommitSha))return refuse();
      await guard(i);
      if(await assertAuthorized(i)!==true||await pointer()!==target(i.expectedCurrentSha)||
          await readIntent(i.operationId)!==undefined)return refuse();
      await checkedRelease(i.sourceCommitSha,"candidate",i);
      if(await recordIntent(i)!==true||!same(i,await readIntent(i.operationId)))return refuse();
      await replace(i,i.expectedCurrentSha,i.sourceCommitSha,"candidate",async()=>await assertAuthorized(i)===true);
      return Object.freeze({status:"switched",sourceCommit:i.sourceCommitSha,activation:"not_requested"});
    },
    async rollback(plan){
      const i=intentOf(plan);
      await guard(i);
      if(!same(i,await readIntent(i.operationId)))return refuse();
      await checkedRelease(i.expectedCurrentSha,"previous",i);
      const source=await pointer();
      if(source===target(i.expectedCurrentSha))return Object.freeze({status:"already_previous"});
      if(source!==target(i.sourceCommitSha))return refuse();
      // Recovery uses only the recorded previous release and current lease.
      // It does not require the now-revoked approval to install the candidate.
      await replace(i,i.sourceCommitSha,i.expectedCurrentSha,"previous",async()=>true);
      return Object.freeze({status:"rolled_back"});
    },
  });
}
