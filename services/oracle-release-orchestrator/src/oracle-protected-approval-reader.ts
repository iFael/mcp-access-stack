import {constants,type Stats} from "node:fs";
import {lstat,open} from "node:fs/promises";
import {posix} from "node:path";
import {TextDecoder} from "node:util";

const {dirname,isAbsolute,join,resolve}=posix;
const MAX_BYTES=4096;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

type FileStat=Pick<Stats,"uid"|"mode"|"nlink"|"size"|"dev"|"ino"|"mtimeMs"|"ctimeMs"|"isDirectory"|"isFile">;
interface ApprovalFile {
  stat():Promise<FileStat>;
  read(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesRead:number}>;
  close():Promise<void>;
}
/** Filesystem seam for the isolated tests; production always supplies Node I/O. */
export interface OracleApprovalFileIO {
  lstat(path:string):Promise<FileStat>;
  open(path:string):Promise<ApprovalFile>;
}
const filesystem:OracleApprovalFileIO={
  lstat:path=>lstat(path),
  open:path=>open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK),
};

function trustedDirectory(s:FileStat):boolean{
  return s.isDirectory() && s.uid===0 && (s.mode&0o022)===0;
}
function trustedFile(s:FileStat,maxBytes:number):boolean{
  const mode=s.mode&0o7777;
  return s.isFile() && s.uid===0 && s.nlink===1 && s.size>0 && s.size<=maxBytes &&
    (mode===0o400||mode===0o440||mode===0o600||mode===0o640);
}
function sameFile(a:FileStat,b:FileStat,maxBytes:number):boolean{
  return trustedFile(b,maxBytes) && a.dev===b.dev && a.ino===b.ino && a.size===b.size &&
    a.mode===b.mode && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
}

/** Read an operation-named JSON file from a host-owned root approval directory.
 * Consumers use separate directories and independently validate purpose and scope. */
export function createOracleProtectedApprovalReader(
  directory:string,
  io:OracleApprovalFileIO=filesystem,
  maxBytes:number=MAX_BYTES,
):(operationId:string)=>Promise<unknown>{
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>16*1024*1024)throw new Error("ORACLE_CONTROL_APPROVAL_SIZE_INVALID");
  if(!isAbsolute(directory) || resolve(directory)!==directory || dirname(directory)===directory)
    throw new Error("ORACLE_CONTROL_APPROVAL_DIRECTORY_INVALID");
  const directories:string[]=[];
  for(let current=directory;;current=dirname(current)){
    directories.unshift(current);
    if(dirname(current)===current)break;
  }
  return async operationId=>{
    if(typeof operationId!=="string" || !uuid.test(operationId) || (io===filesystem && process.platform!=="linux"))return undefined;
    try{
      for(const ancestor of directories)if(!trustedDirectory(await io.lstat(ancestor)))return undefined;
      const path=join(directory,operationId+".json");
      const before=await io.lstat(path);
      if(!trustedFile(before,maxBytes))return undefined;
      const file=await io.open(path);
      try{
        if(!sameFile(before,await file.stat(),maxBytes))return undefined;
        const buffer=Buffer.alloc(before.size+1);
        const {bytesRead}=await file.read(buffer,0,buffer.length,0);
        if(bytesRead!==before.size || !sameFile(before,await file.stat(),maxBytes) ||
          !sameFile(before,await io.lstat(path),maxBytes))return undefined;
        const json=new TextDecoder("utf-8",{fatal:true}).decode(buffer.subarray(0,bytesRead));
        return JSON.parse(json) as unknown;
      }finally{await file.close();}
    }catch{
      return undefined;
    }
  };
}

