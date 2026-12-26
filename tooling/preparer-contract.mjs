export const SEALED_INPUT="/run/mcp-vm1-sealed-input";
const paths=[SEALED_INPUT+"/archive.tar.gz",SEALED_INPUT+"/plan.json"];
const refuse=()=>{throw Error("Preparer confinement not confirmed.");};

export function checkPreparerFence({uid,status,mounts,inheritedSocket}){
  if(!Number.isInteger(uid)||uid<1||inheritedSocket!==false)return refuse();
  const rows=status.split("\n");
  for(const [key,pattern] of Object.entries({
    CapEff:/^0+$/u,CapPrm:/^0+$/u,CapBnd:/^0+$/u,CapAmb:/^0+$/u,
    NoNewPrivs:/^1$/u,Seccomp:/^2$/u,
  })){
    const hits=rows.filter(line=>line.startsWith(key+":"));
    if(hits.length!==1||!pattern.test(hits[0].slice(key.length+1).trim()))return refuse();
  }
  for(const p of paths){
    const hits=mounts.split("\n").map(l=>l.split(" ")).filter(f=>f[4]===p);
    if(hits.length!==1||!hits[0][5]?.split(",").includes("ro"))return refuse();
  }
  return true;
}

export function parseSealedPlan(raw){
  if(typeof raw!=="string"||Buffer.byteLength(raw)>512)throw Error("Invalid sealed plan.");
  const value=JSON.parse(raw);
  if(value===null||Array.isArray(value)||typeof value!=="object"||
     typeof value.sourceCommit!=="string"||!/^[0-9a-f]{40}$/u.test(value.sourceCommit)||
     typeof value.artifactSha256!=="string"||!/^[0-9a-f]{64}$/u.test(value.artifactSha256))throw Error("Invalid sealed plan.");
  const p=Object.freeze({sourceCommit:value.sourceCommit,artifactSha256:value.artifactSha256});
  const canonical=JSON.stringify(p);
  if(raw!==canonical&&raw!==canonical+"\n")throw Error("Invalid sealed plan.");
  return p;
}
