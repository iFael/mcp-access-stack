const maxFrame=4096;
const allowedStatuses=new Set(["passed","rejected","outcome_unknown"]);
const fields=["operationId","planSha256","sourceCommitSha","artifactSha256"];
function matches(proof,identity) { return fields.every(k=>proof?.[k]===identity[k]); }
function exact(obj,names){
  return obj!==null&&typeof obj==="object"&&!Array.isArray(obj)&&
    Object.keys(obj).length===names.length&&names.every(k=>Object.hasOwn(obj,k));
}
function sameProof(a,b) {
  const names=[...fields,"status","cleanupConfirmed","stageFingerprint"];
  return exact(b,names)&&names.every(k=>a[k]===b[k]);
}
function gatedProof(result,identity) {
  if (!matches(result,identity)||!allowedStatuses.has(result.status)||typeof result.cleanupConfirmed!=="boolean"){
    throw Error("unconfirmed proof");
  }
  const proof=Object.fromEntries(fields.map(k=>[k,identity[k]]));
  proof.status=result.status;
  proof.cleanupConfirmed=result.cleanupConfirmed;
  if(result.status==="passed"){
    if(!proof.cleanupConfirmed||!/^[a-f0-9]{64}$/u.test(result.stageFingerprint??""))throw Error("unconfirmed stage");
    proof.stageFingerprint=result.stageFingerprint;
  }
  return proof;
}

async function* frames(input){
  let remaining=Buffer.alloc(0);
  let framesSeen=0;
  for await(const chunk of input){
    if(!Buffer.isBuffer(chunk))throw Error("invalid pipe");
    let start=0;
    while(start<chunk.length){
      const eol=chunk.indexOf(10,start),end=eol<0?chunk.length:eol;
      if(remaining.length+end-start>maxFrame)throw Error("frame overflow");
      remaining=Buffer.concat([remaining,chunk.subarray(start,end)]);
      if(eol<0)break;
      if(++framesSeen>2)throw Error("excess frames");
      const line=new TextDecoder("utf-8",{fatal:true}).decode(remaining);
      remaining=Buffer.alloc(0);
      yield JSON.parse(line);
      start=end+1;
    }
  }
  if(remaining.length)throw Error("unfinished frame");
}

export async function runQualificationPipe({input,output,session,options,identity}){
  async function reply(body){
    const line=JSON.stringify(body)+"\n";
    if(Buffer.byteLength(line)>maxFrame)throw Error("response overflow");
    await new Promise((resolve,reject)=>output.write(line,error=>error?reject(error):resolve()));
  }
  try{
    let proof;
    for await(const message of frames(input)){
      if(!proof){
        if(!exact(message,["op"])||message.op!=="qualify")throw Error("unexpected request");
        proof=gatedProof(await session.qualify(options,identity),identity);
        await reply({ok:true,proof});
        if(proof.status!=="passed")return 0;
      }else{
        if(!exact(message,["op","proof"])||message.op!=="consume"||!sameProof(proof,message.proof)){
          throw Error("unexpected request");
        }
        await session.consume(proof);
        await reply({ok:true,status:"prepared"});
        return 0;
      }
    }
    return 1; // EOF without consuming: let the controller reconcile.
  }catch{
    await reply({ok:false,status:"outcome_unknown"}).catch(()=>{});
    return 1;
  }
}

