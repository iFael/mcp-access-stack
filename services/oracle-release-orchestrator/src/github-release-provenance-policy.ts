import {execFile,execFileSync} from "node:child_process";
import {lstatSync} from "node:fs";
import {createHash} from "node:crypto";
import {lstat} from "node:fs/promises";
import {basename,dirname,isAbsolute} from "node:path";
import {promisify} from "node:util";

import {
  ORACLE_PUBLIC_ARTIFACT_MAX_BYTES,ORACLE_PUBLIC_RELEASE_ASSET_SUFFIXES as SUFFIXES,
  type OraclePublicDistributionInspection,type OraclePublicDistributionRequest,
} from "@mcp-access-stack/update-control-contract";
import {ORACLE_PUBLIC_RELEASE_REPOSITORY as REPO,assertGitHubAttestationReadToken,
  withStagedGitHubReleaseArtifact} from "./github-release-artifact-staging.js";

const VERIFIER="/opt/mcp-access-stack/attestation-verifier/gh";
const CLI_ENV={PATH:"/usr/bin:/bin",GH_PROMPT_DISABLED:"1",GH_NO_UPDATE_NOTIFIER:"1",GH_TELEMETRY:"false"};
const SIGNER=`https://github.com/${REPO}/.github/workflows/release.yml@refs/heads/main`;
const SHA=/^[a-f0-9]{40}$/u;
const DIGEST=/^[a-f0-9]{64}$/u;
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const record=(value:unknown):Record<string,unknown>|undefined =>
  value!==null && typeof value==="object" && !Array.isArray(value)
    ? value as Record<string,unknown> : undefined;

/** Binds successful output from a trusted GitHub attestation verifier. Never
 * pass an unverified downloaded bundle. The caller must verify the signature,
 * expected signer/repo/ref/commit and deny self-hosted runners before calling. */
export function bindVerifiedReleaseStatement(input:{
  runId:number; commitSha:string; tag:string; operationId:string; runTitle:string;
  assets:readonly {name:string;sha256:string}[];
}, verifiedOutput:unknown){
  const invalid=():never=>{throw new Error("ORACLE_RELEASE_PROVENANCE_UNVERIFIED");};
  if(!Number.isSafeInteger(input.runId) || input.runId<1 || !SHA.test(input.commitSha) ||
    !/^v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u.test(input.tag) || input.tag.length>128 ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.operationId) ||
    input.runTitle!==`mcp-release-${input.operationId}` ||
    !Array.isArray(verifiedOutput) || verifiedOutput.length<1 || verifiedOutput.length>16) return invalid();
  const names=SUFFIXES.map(suffix=>`${input.tag}-${suffix}`);
  const expected=new Map(input.assets.map(asset=>[asset.name,asset.sha256]));
  if(input.assets.length!==names.length || expected.size!==names.length ||
    !names.every(name=>DIGEST.test(expected.get(name)??""))) return invalid();
  const assetDigestSha256=hash(names.map(name=>`${name}:${expected.get(name)!}`).join("\n"));
  const invocation=`https://github.com/${REPO}/actions/runs/${input.runId}/attempts/1`;
  for(const candidate of verifiedOutput){
    const result=record(record(candidate)?.verificationResult);
    const cert=record(record(result?.signature)?.certificate);
    const statement=record(result?.statement);
    if(cert?.subjectAlternativeName!==SIGNER || cert.sourceRepositoryDigest!==input.commitSha ||
      cert.runInvocationURI!==invocation || statement?.predicateType!=="https://slsa.dev/provenance/v1" ||
      !Array.isArray(statement.subject) || statement.subject.length!==names.length) continue;
    const matched=new Set<string>();
    for(const value of statement.subject){
      const subject=record(value), path=subject?.name;
      const sha256=record(subject?.digest)?.sha256;
      if(typeof path!=="string" || typeof sha256!=="string") break;
      const name=path.startsWith("release-assets/") ? path.slice("release-assets/".length) : path;
      if(matched.has(name) || expected.get(name)!==sha256) break;
      matched.add(name);
    }
    if(matched.size!==names.length) continue;
    return {operationId:input.operationId,verifiedStatementSha256:hash(JSON.stringify(statement)),
      assetDigestSha256};
  }
  return invalid();
}

/** The host installs the qualified binary at a fixed root-owned path. Check
 * every ancestor so the service user cannot replace the directory or binary. */
function trustedVerifierPath():string {
  try {
    if(process.platform==="linux") {
      for(let path=dirname(VERIFIER);;path=dirname(path)){
        const directory=lstatSync(path);
        if(!directory.isDirectory() || directory.uid!==0 || (directory.mode&0o022)!==0)
          throw new Error();
        if(dirname(path)===path)break;
      }
      const file=lstatSync(VERIFIER);
      if(file.isFile() && file.uid===0 && file.nlink===1 && file.size>0 &&
        ((file.mode&0o7777)===0o755 || (file.mode&0o7777)===0o555))return VERIFIER;
    }
  } catch {/* A missing or untrusted executable is a startup no-go. */}
  throw new Error("ORACLE_RELEASE_PROVENANCE_VERIFIER_UNAVAILABLE");
}

export function assertAttestationVerifierHelp(help:string):void {
  const declarations=new Set(help.split(/\r?\n/u).map(line=>
    /^[ \t]*(?:-[A-Za-z0-9],[ \t]+)?(--[a-z0-9-]+)(?:\[=true\|false\])?(?=[ \t]|$)/u.exec(line)?.[1],
  ));
  if(!["--cert-identity","--source-ref","--source-digest","--deny-self-hosted-runners","--format"]
    .every(flag=>declarations.has(flag))) {
    throw new Error("ORACLE_RELEASE_PROVENANCE_VERIFIER_INCOMPATIBLE");
  }
}

export function assertOracleAttestationVerifierReady():void {
  const binary=trustedVerifierPath();
  try {
    const help=execFileSync(binary,["attestation","verify","--help"],{
      encoding:"utf8",timeout:5_000,maxBuffer:64*1024,env:CLI_ENV,
    });
    assertAttestationVerifierHelp(help);
    return;
  } catch {/* Prevent dispatch when the installed verifier cannot enforce policy. */}
  throw new Error("ORACLE_RELEASE_PROVENANCE_VERIFIER_INCOMPATIBLE");
}

/** Execute the protected host verifier without a shell. A dedicated read token
 * comes from the trusted host, not the release or its approval JSON. */
export async function verifyGitHubReleaseAssetProvenance(
  input:Parameters<typeof bindVerifiedReleaseStatement>[0],
  artifactPath:string, readToken:string,
):Promise<ReturnType<typeof bindVerifiedReleaseStatement>> {
  if(process.platform!=="linux" || !isAbsolute(artifactPath) ||
    !input.assets.some(asset=>asset.name===basename(artifactPath)) ||

    !SHA.test(input.commitSha)) throw new Error("ORACLE_RELEASE_PROVENANCE_INPUT_INVALID");
  assertGitHubAttestationReadToken(readToken);
  const stat=await lstat(artifactPath);
  if(!stat.isFile() || stat.size<1 || stat.size>ORACLE_PUBLIC_ARTIFACT_MAX_BYTES)
    throw new Error("ORACLE_RELEASE_PROVENANCE_ARTIFACT_INVALID");
  let verified:unknown;
  try {
    const {stdout}=await promisify(execFile)(trustedVerifierPath(),[
      "attestation","verify",artifactPath,"--repo",REPO,"--hostname","github.com",
      "--cert-identity",SIGNER,"--source-ref","refs/heads/main",
      "--source-digest",input.commitSha,"--deny-self-hosted-runners","--format","json",
    ],{timeout:45_000,maxBuffer:256*1024,env:{
      ...CLI_ENV,GH_TOKEN:readToken,
    }});
    verified=JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("ORACLE_RELEASE_PROVENANCE_VERIFIER_FAILED");
  }
  return bindVerifiedReleaseStatement(input,verified);
}

/** The host's authenticated bridge supplies metadata only. The verifier's
 * own read credential stages exactly one asset inside the Oracle process. */
export function createAttestedGitHubDistributionInspector(dependencies:{
  inspect(input:OraclePublicDistributionRequest):Promise<OraclePublicDistributionInspection>;
  getReadToken():string;
}):import("./release-public-distribution-capability.js").TypedPublicDistributionPort["inspectDistribution"] {
  return async(runId,tag,commitSha,operationId)=>{
    const observed=await dependencies.inspect({runId,tag,commitSha,operationId});
    if(observed.workflowRunId!==runId || observed.sourceCommitSha!==commitSha ||
      observed.releaseTag!==tag || observed.runTitle!=="mcp-release-"+operationId ||
      observed.releasePublished!==true || observed.integrityVerified!==true ||
      !DIGEST.test(observed.assetInventorySha256))
      throw new Error("ORACLE_RELEASE_PROVENANCE_OBSERVATION_INVALID");
    const token=dependencies.getReadToken();
    const provenance=await withStagedGitHubReleaseArtifact(observed,token,path=>
      verifyGitHubReleaseAssetProvenance({
        runId,tag,commitSha,operationId,runTitle:observed.runTitle,assets:observed.assets,
      },path,token));
    if(provenance.assetDigestSha256!==observed.assetInventorySha256)
      throw new Error("ORACLE_RELEASE_PROVENANCE_OBSERVATION_INVALID");
    return {workflowRunId:runId,sourceCommitSha:commitSha,releaseTag:tag,
      integrityVerified:true,releasePublished:true,provenance,
      manifestSha256:provenance.verifiedStatementSha256,
      assetDigestSha256:provenance.assetDigestSha256};
  };
}
