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
  const unexpected=entries.find(row=>row[4]?.startsWith("/run/")&&!privateRunMounts.has(row[4]));
  if(unexpected){
    // Only fixed exit codes cross the CI boundary; no mount paths or options.
    switch(unexpected[4].split("/")[2]){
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
