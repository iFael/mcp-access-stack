import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { describeMigrationBatch, projectUpdateJournal } from "./oracle-update-migration-staging.mjs";

const FILE = /^upd_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/u;
const MAX_RECORDS = 10000;
const MAX_RECORD_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const sha = value => createHash("sha256").update(value).digest("hex");
const comparable = path => process.platform === "win32" ? path.toLowerCase() : path;
const sameEntry = (a,b) => a.dev === b.dev && a.ino === b.ino;
const sameRecord = (a,b) => sameEntry(a,b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const fail = code => { throw new Error(code); };
const osError = error => typeof error?.code === "string";

async function openRoot(directory) {
  const path=resolve(directory);
  try {
    const stat=await lstat(path,{bigint:true});
    if (!stat.isDirectory() || stat.isSymbolicLink() || comparable(await realpath(path))!==comparable(path)) {
      fail("MIGRATION_UNSAFE_SOURCE_ROOT");
    }
    return {path,stat};
  }catch(error){
    if(error?.code==="ENOENT") fail("MIGRATION_SOURCE_ABSENT");
    if(osError(error)) fail("MIGRATION_SOURCE_INACCESSIBLE");
    throw error;
  }
}

async function inventory(root) {
  const current=await openRoot(root.path);
  if(!sameEntry(current.stat,root.stat)) fail("MIGRATION_SOURCE_CHANGED");
  const names=[];
  const directory=await opendir(root.path);
  for await (const entry of directory) {
    // In-progress atomic writes are not a trustworthy migration snapshot.
    if(!FILE.test(entry.name) || !entry.isFile() || entry.isSymbolicLink()) fail("MIGRATION_UNEXPECTED_SOURCE_ENTRY");
    names.push(entry.name);
    if(names.length>MAX_RECORDS) fail("MIGRATION_EXPORT_LIMIT");
  }
  return names.sort();
}

async function readStable(root,name,budget) {
  const path=join(root.path,name);
  const before=await lstat(path,{bigint:true});
  if(!before.isFile() || before.isSymbolicLink() || before.nlink!==1n) fail("MIGRATION_UNSAFE_SOURCE_RECORD");
  if (before.size<1n || before.size>BigInt(MAX_RECORD_BYTES) || before.size>BigInt(budget)) fail("MIGRATION_EXPORT_LIMIT");
  const f=await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW??0));
  try {
    const stat=await f.stat({bigint:true});
    if(!sameRecord(before,stat)) fail("MIGRATION_SOURCE_CHANGED");
    const buffer=Buffer.alloc(Number(before.size)+1);
    let consumed=0;
    while(consumed<buffer.length){
      const result=await f.read(buffer,consumed,buffer.length-consumed,null);
      if(result.bytesRead===0) break;
      consumed+=result.bytesRead;
    }
    if(consumed!==Number(before.size) || !sameRecord(before,await f.stat({bigint:true})) ||
      !sameRecord(before,await lstat(path,{bigint:true}))) fail("MIGRATION_SOURCE_CHANGED");
    return buffer.subarray(0,consumed);
  }finally{await f.close();}
}

/**
 * Use on a host-local, trusted snapshot of exactly one runner journal directory.
 * The caller binds journal IDs to owner/repo/materialization from authoritative
 * inventory. This function does not grant that binding or enforce quiescence.
 * It detects observable races; live reads are not a substitute for a cutover fence.
 */
export async function exportUpdateJournal({directory,source,resolveBinding}) {
  if(typeof directory!=="string" || !isAbsolute(directory) || !["oracle","windows"].includes(source) ||
    typeof resolveBinding!=="function") fail("MIGRATION_INVALID_EXPORT_REQUEST");
  const root=await openRoot(directory);
  try {
    const names=await inventory(root), fingerprints=[], projected=[];
    let budget=MAX_TOTAL_BYTES;
    for(const name of names) {
      const bytes=await readStable(root,name,budget);
      budget-=bytes.length;
      let record;
      try { record=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)); }
      catch { fail("MIGRATION_MALFORMED_SOURCE_RECORD"); }
      const id=name.slice(0,-5);
      if(record?.updateId!==id) fail("MIGRATION_MISMATCHED_SOURCE_ID");
      const binding=await resolveBinding({source,updateId:id});
      if(!binding) fail("MIGRATION_MISSING_SOURCE_BINDING");
      projected.push(projectUpdateJournal({source,binding,record}));
      fingerprints.push(sha(bytes));
    }
    budget=MAX_TOTAL_BYTES;
    for(let i=0;i<names.length;i++){
      const bytes=await readStable(root,names[i],budget);
      budget-=bytes.length;
      if(sha(bytes)!==fingerprints[i]) fail("MIGRATION_SOURCE_CHANGED");
    }
    if(JSON.stringify(names)!==JSON.stringify(await inventory(root))) fail("MIGRATION_SOURCE_CHANGED");
    if(projected.length===0) return {state:"empty",source,records:[],manifest:{count:0,digest:sha("[]")}};
    const {count,digest}=describeMigrationBatch(projected);
    return {state:"ready",source,records:projected,manifest:{count,digest}};
  }catch(error){
    if(error?.code==="ENOENT" || error?.code==="ELOOP") fail("MIGRATION_SOURCE_CHANGED");
    if(osError(error)) fail("MIGRATION_SOURCE_INACCESSIBLE");
    throw error;
  }
}
