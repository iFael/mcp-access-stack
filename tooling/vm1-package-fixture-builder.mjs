import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
const [work, sourceCommit]=process.argv.slice(2);
if(process.argv.length!==4||!path.isAbsolute(work)||! /^[a-f0-9]{40}$/u.test(sourceCommit))process.exit(1);
const tree=path.join(work,"package-fixture-input");
await mkdir(tree,{mode:0o700});
const maps=new Map([
 ["services/oracle-release-orchestrator/package.json","{}\n"],
 ["services/oracle-release-orchestrator/dist/server.js","module.exports = Object.freeze({ proof: 'benign-qualification-fixture' });\n"],
 ["services/oracle-release-orchestrator/dist/oracle-channel-connector-server.js","module.exports = Object.freeze({ proof: 'benign-qualification-fixture' });\n"],
 ["node_modules/@mcp-access-stack/update-control-contract/package.json","{}\n"],
 ["node_modules/@mcp-access-stack/update-control-contract/dist/index.js","// fixture\n"],
 ["node_modules/ws/package.json","{}\n"],
 ["tooling/update-control-oracle-runtime.mjs","// fixture; not executed\n"],
]);
for(const name of ["mcp-v3-oracle-read-api.service","mcp-v3-update-control-oracle-channel.service"]){
 const rel="deploy/linux/"+name;
 maps.set(rel,await readFile(rel));
}
const entries=[];
for(const [rel,content] of maps){
 const bytes=Buffer.from(content),f=path.join(tree,rel);
 await mkdir(path.dirname(f),{recursive:true,mode:0o700});
 await writeFile(f,bytes,{flag:"wx",mode:0o600});
 entries.push({path:rel,sizeBytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")});
}
await writeFile(path.join(tree,"manifest.json"),JSON.stringify({
 schemaVersion:1,product:"mcp-v3-update-control-oracle-runtime",sourceCommit,minimumNodeMajor:26,files:entries,
 dependencies:{"@mcp-access-stack/update-control-contract":"0.1.0",ws:"8.21.0"},
}),{flag:"wx",mode:0o600});
execFileSync("/usr/bin/tar",["--create","--gzip","--file",path.join(work,"vm1-qualification-fixture.tar.gz"),
 "--format=ustar","--no-recursion","--directory",tree,...maps.keys(),"manifest.json"],{
  stdio:"ignore",timeout:15000,env:{PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C"},
});
await rm(tree,{recursive:true,force:false});
