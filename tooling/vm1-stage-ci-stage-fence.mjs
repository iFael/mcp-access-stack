import {checkPreparerFence} from "./preparer-contract.mjs";

export const OUTPUT="/run/mcp-vm1-stage-ci";
const protectedRoots=["/etc","/home","/opt","/root","/run","/tmp","/usr","/var"];
export function checkStageFence(facts){
  checkPreparerFence(facts);
  const entries=facts.mounts.split("\n").filter(Boolean).map(row=>row.split(" "));
  const flags=entry=>entry[5]?.split(",")??[];
  const at=target=>entries.filter(row=>row[4]===target);
  const output=at(OUTPUT);
  if(at("/").length!==1 || !flags(at("/")[0]).includes("ro") ||
     output.length!==1 || !flags(output[0]).includes("rw")) throw Error("Stage output mount not proven.");
  for(const entry of entries){
    const target=entry[4];
    if(target!==OUTPUT && typeof target==="string" && flags(entry).includes("rw") &&
       protectedRoots.some(root=>target===root||target.startsWith(root+"/"))) {
      throw Error("Unexpected writable host storage mount.");
    }
  }
  return true;
}
export function assertEmpty(entries){
  if(entries.length!==0) throw Error("Stage output already exists.");
  return true;
}
