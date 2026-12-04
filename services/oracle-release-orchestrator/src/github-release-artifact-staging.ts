import {createHash} from "node:crypto";
import {createWriteStream} from "node:fs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {
  ORACLE_PUBLIC_ARTIFACT_MAX_BYTES,parseOracleWorkflowResult,
  type OraclePublicDistributionInspection,
} from "@mcp-access-stack/update-control-contract";

export const ORACLE_PUBLIC_RELEASE_REPOSITORY="iFael/mcp-access-stack";
export function assertGitHubAttestationReadToken(token:string):void {
  if(!/^[A-Za-z0-9_]{32,512}$/u.test(token))
    throw new Error("ORACLE_RELEASE_PROVENANCE_READ_CREDENTIAL_INVALID");
}

async function downloadArtifact(
  assetId:number,token:string,fetchImpl:typeof fetch,signal:AbortSignal,
):Promise<Response> {
  try{
    const response=await fetchImpl(
      "https://api.github.com/repos/"+ORACLE_PUBLIC_RELEASE_REPOSITORY+"/releases/assets/"+assetId,{
        cache:"no-store",redirect:"manual",signal,
        headers:{"accept":"application/octet-stream","x-github-api-version":"2022-11-28",
          "authorization":"Bearer "+token},
      });
    if(response.status!==302)return response;
    const location=response.headers.get("location");
    await response.body?.cancel();
    if(!location || location.length>8192)throw new Error();
    const url=new URL(location);
    if(url.protocol!=="https:" || url.hostname!=="release-assets.githubusercontent.com" ||
      url.username || url.password || (url.port!=="" && url.port!=="443") || url.hash)
      throw new Error();
    // GitHub supplies a short-lived asset URL. Send the token only to api.github.com.
    return await fetchImpl(url,{cache:"no-store",redirect:"error",signal});
  }catch{
    throw new Error("ORACLE_PUBLIC_ARTIFACT_DOWNLOAD_FAILED");
  }
}

async function stageArtifact(
  response:Response,file:string,expectedSize:number,digest:string,signal:AbortSignal,
):Promise<void> {
  const declared=response.headers.get("content-length");
  if(response.status!==200 || !response.body ||
    (declared!==null && (!/^[1-9][0-9]*$/u.test(declared) || Number(declared)!==expectedSize))){
    await response.body?.cancel();
    throw new Error("ORACLE_PUBLIC_ARTIFACT_RESPONSE_INVALID");
  }
  const hash=createHash("sha256");
  let bytes=0;
  const bounded=new Transform({
    transform(chunk:Buffer,_encoding,callback){
      bytes+=chunk.length;
      if(bytes>expectedSize || bytes>ORACLE_PUBLIC_ARTIFACT_MAX_BYTES)
        return callback(new Error("ORACLE_PUBLIC_ARTIFACT_SIZE_MISMATCH"));
      hash.update(chunk);
      callback(null,chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
    bounded,createWriteStream(file,{flags:"wx",mode:0o600}),{signal},
  );
  if(bytes!==expectedSize || hash.digest("hex")!==digest)
    throw new Error("ORACLE_PUBLIC_ARTIFACT_DIGEST_MISMATCH");
}

/** Stage only the checked Linux x64 asset for one verification, keeping its
 * path local and removing the temporary directory on every outcome. */
export async function withStagedGitHubReleaseArtifact<T>(
  observation:OraclePublicDistributionInspection,token:string,
  verify:(path:string)=>Promise<T>,fetchImpl:typeof fetch=fetch,
):Promise<T> {
  assertGitHubAttestationReadToken(token);
  const inspected=parseOracleWorkflowResult("inspect_public_distribution",observation);
  if(typeof inspected!=="object" || !("workflowRunId" in inspected))
    throw new Error("ORACLE_PUBLIC_ARTIFACT_OBSERVATION_INVALID");
  const name=inspected.releaseTag+"-linux-x64.tar.gz";
  const asset=inspected.assets.find(item=>item.name===name)!;
  const directory=await mkdtemp(join(tmpdir(),"mcp-oracle-attestation-"));
  try{
    const file=join(directory,asset.name),signal=AbortSignal.timeout(90_000);
    const response=await downloadArtifact(inspected.artifactId,token,fetchImpl,signal);
    await stageArtifact(response,file,inspected.artifactSize,asset.sha256,signal);
    return await verify(file);
  }finally{
    await rm(directory,{recursive:true,force:true});
  }
}
