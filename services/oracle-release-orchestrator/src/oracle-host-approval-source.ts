import {constants,type Stats} from "node:fs";
import {lstat,open} from "node:fs/promises";
import {posix} from "node:path";
import {TextDecoder} from "node:util";
import type {OracleHostApproval,OracleHostApprovalReader} from "./oracle-host-approval.js";
import {beta80ReleaseBlueprint} from "./workflows/beta80-sequence.v1.js";

// Approval paths are Oracle Linux paths even when the contract is tested on Windows.
const {dirname,isAbsolute,join,resolve}=posix;
const MAX_BYTES=4096;
const MAX_LIFETIME_MS=30*60*1000;
const ID="[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const uuid=new RegExp("^"+ID+"$","u");
const owner=new RegExp("^user:usr_"+ID+"$","u");
const repo=new RegExp("^repo_"+ID+"$","u");
const materialization=new RegExp("^mat_"+ID+"$","u");
const actor=/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;
const sha=/^[a-f0-9]{40}$/u;
const effects=new Set<string>(beta80ReleaseBlueprint.steps
  .filter(step=>step.executionClass==="external_effect").map(step=>step.action));
const fields=["operationId","workspaceId","authenticatedActorId","scope","runId",
  "sourceCommitSha","expectedLastSeq","issuedAtMs","expiresAtMs","allowedEffects"];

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

function exactObject(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
  return value!==null && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}
function matches(value:unknown,pattern:RegExp):value is string{
  return typeof value==="string" && pattern.test(value);
}
function natural(value:unknown):value is number{
  return typeof value==="number" && Number.isSafeInteger(value) && value>=0;
}
function parseApproval(value:unknown,operationId:string):OracleHostApproval|undefined{
  if(!exactObject(value,fields) || value.operationId!==operationId ||
    value.workspaceId!=="mcp-access-stack" || !matches(value.authenticatedActorId,actor) ||
    !matches(value.runId,uuid) || !matches(value.sourceCommitSha,sha) ||
    !natural(value.expectedLastSeq) || !natural(value.issuedAtMs) || !natural(value.expiresAtMs) ||
    value.expiresAtMs<=value.issuedAtMs || value.expiresAtMs-value.issuedAtMs>MAX_LIFETIME_MS ||
    !Array.isArray(value.allowedEffects) || value.allowedEffects.length>effects.size ||
    new Set(value.allowedEffects).size!==value.allowedEffects.length ||
    value.allowedEffects.some(k=>typeof k!=="string"||!effects.has(k)))return undefined;
  const scope=value.scope;
  if(!exactObject(scope,["ownerScope","repositoryId","target"]) ||
    !matches(scope.ownerScope,owner) || !matches(scope.repositoryId,repo))return undefined;
  const target=scope.target;
  if(!(exactObject(target,["kind"]) && target.kind==="repository") &&
    !(exactObject(target,["kind","materializationId"]) &&
      target.kind==="materialization" && matches(target.materializationId,materialization)))return undefined;
  return value as unknown as OracleHostApproval;
}

function trustedDirectory(s:FileStat):boolean{
  return s.isDirectory() && s.uid===0 && (s.mode&0o022)===0;
}
function trustedFile(s:FileStat):boolean{
  const mode=s.mode&0o7777;
  return s.isFile() && s.uid===0 && s.nlink===1 && s.size>0 && s.size<=MAX_BYTES &&
    (mode===0o400||mode===0o440||mode===0o600||mode===0o640);
}
function sameFile(a:FileStat,b:FileStat):boolean{
  return trustedFile(b) && a.dev===b.dev && a.ino===b.ino && a.size===b.size &&
    a.mode===b.mode && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
}

/** Read an operation-named JSON file from a host-owned root approval directory.
 * Consumers use separate directories and independently validate purpose and scope. */
export function createOracleProtectedApprovalReader(
  directory:string,
  io:OracleApprovalFileIO=filesystem,
):(operationId:string)=>Promise<unknown>{
  if(!isAbsolute(directory) || resolve(directory)!==directory || dirname(directory)===directory)
    throw new Error("ORACLE_CONTROL_APPROVAL_DIRECTORY_INVALID");
  const directories:string[]=[];
  for(let current=directory;;current=dirname(current)){
    directories.unshift(current);
    if(dirname(current)===current)break;
  }
  return async operationId=>{
    if(!matches(operationId,uuid) || (io===filesystem && process.platform!=="linux"))return undefined;
    try{
      for(const ancestor of directories)if(!trustedDirectory(await io.lstat(ancestor)))return undefined;
      const path=join(directory,operationId+".json");
      const before=await io.lstat(path);
      if(!trustedFile(before))return undefined;
      const file=await io.open(path);
      try{
        if(!sameFile(before,await file.stat()))return undefined;
        const buffer=Buffer.alloc(before.size+1);
        const {bytesRead}=await file.read(buffer,0,buffer.length,0);
        if(bytesRead!==before.size || !sameFile(before,await file.stat()) ||
          !sameFile(before,await io.lstat(path)))return undefined;
        const json=new TextDecoder("utf-8",{fatal:true}).decode(buffer.subarray(0,bytesRead));
        return JSON.parse(json) as unknown;
      }finally{await file.close();}
    }catch{
      return undefined;
    }
  };
}

/** A missing/removed approval file is revoked immediately on the next read. */
export function createOracleApprovalFileReader(
  directory:string,
  io:OracleApprovalFileIO=filesystem,
):OracleHostApprovalReader{
  const read=createOracleProtectedApprovalReader(directory,io);
  return async operationId=>parseApproval(await read(operationId),operationId);
}
