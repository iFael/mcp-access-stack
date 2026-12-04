import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {lstat} from "node:fs/promises";
import {basename,isAbsolute} from "node:path";
import {promisify} from "node:util";

const REPO="iFael/mcp-access-stack";
const SIGNER=`https://github.com/${REPO}/.github/workflows/release.yml@refs/heads/main`;
const SHA=/^[a-f0-9]{40}$/u;
const DIGEST=/^[a-f0-9]{64}$/u;
const SUFFIXES=["windows-x64.zip","linux-x64.tar.gz","linux-arm64.tar.gz",
  "linux-amd64.deb","linux-arm64.deb"] as const;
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

/** Execute the OS-managed verifier without a shell. A dedicated read token
 * comes from the trusted host, not the release or its approval JSON. */
export async function verifyGitHubReleaseAssetProvenance(
  input:Parameters<typeof bindVerifiedReleaseStatement>[0],
  artifactPath:string, readToken:string,
):Promise<ReturnType<typeof bindVerifiedReleaseStatement>> {
  if(process.platform!=="linux" || !isAbsolute(artifactPath) ||
    !input.assets.some(asset=>asset.name===basename(artifactPath)) ||
    !SHA.test(input.commitSha) || readToken.length<1 || readToken.length>512 ||
    /\s/u.test(readToken)) throw new Error("ORACLE_RELEASE_PROVENANCE_INPUT_INVALID");
  const stat=await lstat(artifactPath);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.size<1 || stat.size>256*1024*1024)
    throw new Error("ORACLE_RELEASE_PROVENANCE_ARTIFACT_INVALID");
  let verified:unknown;
  try {
    const {stdout}=await promisify(execFile)("/usr/bin/gh",[
      "attestation","verify",artifactPath,"--repo",REPO,"--hostname","github.com",
      "--cert-identity",SIGNER,"--source-ref","refs/heads/main",
      "--source-digest",input.commitSha,"--deny-self-hosted-runners","--format","json",
    ],{timeout:45_000,maxBuffer:256*1024,env:{
      PATH:"/usr/bin:/bin",GH_TOKEN:readToken,GH_PROMPT_DISABLED:"1",GH_NO_UPDATE_NOTIFIER:"1",
    }});
    verified=JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("ORACLE_RELEASE_PROVENANCE_VERIFIER_FAILED");
  }
  return bindVerifiedReleaseStatement(input,verified);
}

type InspectionIdentity = Pick<Parameters<typeof bindVerifiedReleaseStatement>[0],
  "runId"|"commitSha"|"tag">;
interface AuthenticatedReleaseObservation extends InspectionIdentity {
  readonly runTitle:string;
  readonly releasePublished:true;
  readonly assets:Parameters<typeof bindVerifiedReleaseStatement>[0]["assets"];
  readonly assetInventorySha256:string;
  /** One bounded artifact from the exact release, staged by the trusted host. */
  readonly artifactPath:string;
}

/** Host wiring point: these inputs must come from the authenticated GitHub
 * reader and its bounded staging, never from the release request. */
export function createAttestedGitHubDistributionInspector(dependencies:{
  observeRelease(identity:InspectionIdentity):Promise<AuthenticatedReleaseObservation>;
  getReadToken():Promise<string>;
}):import("./release-public-distribution-capability.js").TypedPublicDistributionPort["inspectDistribution"] {
  return async(runId,tag,commitSha,operationId)=>{
    const observed=await dependencies.observeRelease({runId,tag,commitSha});
    if(observed.runId!==runId || observed.commitSha!==commitSha || observed.tag!==tag ||
      observed.releasePublished!==true || !DIGEST.test(observed.assetInventorySha256))
      throw new Error("ORACLE_RELEASE_PROVENANCE_OBSERVATION_INVALID");
    const provenance=await verifyGitHubReleaseAssetProvenance({
      runId,tag,commitSha,operationId,runTitle:observed.runTitle,assets:observed.assets,
    },observed.artifactPath,await dependencies.getReadToken());
    if(provenance.assetDigestSha256!==observed.assetInventorySha256)
      throw new Error("ORACLE_RELEASE_PROVENANCE_OBSERVATION_INVALID");
    return {workflowRunId:runId,sourceCommitSha:commitSha,releaseTag:tag,
      integrityVerified:true,releasePublished:true,provenance,
      manifestSha256:provenance.verifiedStatementSha256,
      assetDigestSha256:provenance.assetDigestSha256};
  };
}
