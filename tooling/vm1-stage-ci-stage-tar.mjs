import {spawnSync} from "node:child_process";
import {closeSync,fstatSync,mkdtempSync,openSync,readSync,rmdirSync,unlinkSync,writeFileSync} from "node:fs";
import path from "node:path";

const FILE_LIMIT=16*1024*1024; // same maximum allowed regular entry size
const ARCHIVE_LIMIT=64*1024*1024;
const CAP=4*1024*1024;

// No Node pipe or socketpair: pass only explicitly opened regular descriptors.
// The launcher's private stage directory bounds scratch access; GNU tar's
// output and writes are also capped by the child file-size limit.
export function privateTarRunner(inbox) {
  return (args,{cwd,input,maxBuffer})=>{
    if(!Array.isArray(args)||!Number.isSafeInteger(maxBuffer)||maxBuffer<1||maxBuffer>CAP||
       (input!==undefined&&(!Buffer.isBuffer(input)||input.length>ARCHIVE_LIMIT))){
      throw Error("Archive operation exceeds its bounds.");
    }
    const dir=mkdtempSync(path.join(inbox,".tar-"));
    const inFile=path.join(dir,"in"), outFile=path.join(dir,"out");
    let source, output, sink;
    try{
      writeFileSync(inFile,input??Buffer.alloc(0),{flag:"wx",mode:0o600});
      source=openSync(inFile,"r");
      output=openSync(outFile,"wx+",0o600);
      sink=openSync("/dev/null","w");
      const limit=args.includes("--directory")?Math.max(FILE_LIMIT,maxBuffer):maxBuffer;
      const result=spawnSync("/usr/bin/prlimit",["--fsize="+limit,"--","/usr/bin/tar",...args],{
        cwd,stdio:[source,output,sink],timeout:30_000,killSignal:"SIGKILL",
        env:{PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C"},
      });
      const size=fstatSync(output).size;
      if(result.error||result.status!==0||size>maxBuffer)throw Error("GNU tar rejected bounded staging.");
      const data=Buffer.alloc(size);
      let offset=0;
      while(offset<size){
        const n=readSync(output,data,offset,size-offset,offset);
        if(n<=0)throw Error("Incomplete tar output.");
        offset+=n;
      }
      return data;
    } finally {
      for(const f of [source,output,sink]) if(f!==undefined)closeSync(f);
      for(const f of [inFile,outFile]){
        try{unlinkSync(f);}catch(e){if(e?.code!=="ENOENT")throw e;}
      }
      rmdirSync(dir);
    }
  };
}
