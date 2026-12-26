import {checkPreparerFence,SEALED_INPUT} from "./preparer-contract.mjs";

export const OUTPUT="/run/mcp-vm1-stage-ci";
const privateRunMounts=new Set([OUTPUT,SEALED_INPUT+"/archive.tar.gz",SEALED_INPUT+"/plan.json"]);
const protectedRoots=["/etc","/home","/opt","/root","/run","/tmp","/usr","/var"];
export function checkStageFence(facts){
  try { checkPreparerFence(facts); } catch { refuse(62); }
  const entries=facts.mounts.split("\n").filter(Boolean).map(row=>row.split(" "));
  const flags=entry=>entry[5]?.split(",")??[];
  const at=target=>entries.filter(row=>row[4]===target);
  const run=at("/run");
  // An exact, fresh read-only tmpfs must hide the whole host /run.
  if(run.length!==1) refuse(71);
  if(run[0][3]!=="/") refuse(72);
  if(!flags(run[0]).includes("ro")) refuse(73);
  if(run[0][run[0].indexOf("-",6)+1]!=="tmpfs") refuse(74);
  const fullyPrivate=row=>row.indexOf("-",6)===6;
  if(at("/").length!==1 || !fullyPrivate(at("/")[0]) || !fullyPrivate(run[0])) refuse(82);
  const incoming=at("/run/systemd/incoming");
  if(incoming.length>1) refuse(82);
  for(const row of entries){
    const path=row[4];
    if(!path?.startsWith("/run/") || privateRunMounts.has(path)) continue;
    // Only this systemd-created mount can remain, and it must have no propagation.
    if(path==="/run/systemd/incoming"){
      const expectedRoot="/systemd/propagate/mcp-v3-oracle-stage-ci.service";
      const fs=row[row.indexOf("-",6)+1];
      if((row[3]!==expectedRoot && row[3]!=="/run"+expectedRoot) ||
         fs!=="tmpfs" || !flags(row).includes("ro")) refuse(81);
      if(!fullyPrivate(row)) refuse(82);
      continue;
    }
    switch(path.split("/")[2]){
      case "systemd": refuse(76); break;
      case "private": refuse(77); break;
      case "credentials": refuse(78); break;
      case "mcp-vm1-sealed-input": refuse(79); break;
      default: refuse(75);
    }
  }
  const output=at(OUTPUT);
  if(at("/").length!==1 || !flags(at("/")[0]).includes("ro")) refuse(63);
  if(output.length!==1 || !flags(output[0]).includes("rw")) refuse(64);
  for(const entry of entries){
    const target=entry[4];
    if(target!==OUTPUT && typeof target==="string" && flags(entry).includes("rw") &&
       protectedRoots.some(root=>target===root||target.startsWith(root+"/"))) {
      refuse(65);
    }
  }
  return true;
}
export function assertEmpty(entries){
  if(entries.length!==0) throw Error("Stage output already exists.");
  return true;
}

function refuse(stageCode) {
  throw Object.assign(Error("Stage sandbox not proven."), {stageCode});
}
