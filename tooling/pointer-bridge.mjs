// The controller is started by the trusted Python parent. There is no socket,
// command payload, credential or caller-supplied path in this transport.
export function createPointerBridge(input,output,intent){
  const chunks=input[Symbol.asyncIterator]();
  let busy=false;
  let count=0;
  let recorded=false;
  let closed=false;
  const send=msg=>new Promise((resolve,reject)=>{
    output.write(msg+"\n",error=>error?reject(error):resolve());
  });
  async function query(msg){
    if(closed||busy||++count>31)throw Error("Invalid pointer pipe phase.");
    busy=true;
    try{
      await send(msg);
      let value="";
      while(value.length<2){
        const part=await chunks.next();
        if(part.done||!Buffer.isBuffer(part.value)||part.value.length>2)throw Error("Invalid response.");
        value+=part.value.toString("latin1");
      }
      if(value==="1\n")return true;
      if(value==="0\n")return false;
      throw Error("Invalid response.");
    } catch(error){
      closed=true;
      throw error;
    } finally{busy=false;}
  }
  return Object.freeze({
    assertLease:()=>query("guard"),
    assertUnitsReady:()=>query("guard"),
    assertAuthorized:()=>query("authorize"),
    async recordIntent(proposed){
      if(recorded||Object.keys(proposed).length!==Object.keys(intent).length||
          Object.keys(intent).some(k=>proposed[k]!==intent[k]))throw Error("Invalid pointer scope.");
      recorded=true;
      return query("record");
    },
    async readIntent(operationId){
      if(operationId!==intent.operationId)throw Error("Invalid pointer scope.");
      return await query("read")?intent:undefined;
    },
    async finish(status){
      if(closed||busy||!["switched","rolled_back","already_previous"].includes(status))
        throw Error("Invalid pointer result.");
      closed=true;
      await send("done:"+status);
      await chunks.return?.();
    },
  });
}
