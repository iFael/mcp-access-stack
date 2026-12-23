import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { dirname, join, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { assertVm2OffManifest, ghVersionSupportsVm2Verification,
  githubAttestationArgs, matchesVm2OffCertificate } from "./browser-only-vm2-off-artifact.mjs";

const run = promisify(execFile);
const repo = "iFael/mcp-access-stack";
const repoId = "1379020190";
const workflowPath = ".github/workflows/vm2-browser-only-off.yml";
const gh = "/usr/bin/gh";
const maxArchive = 128 * 1024 * 1024;
const hash = value => createHash("sha256").update(value).digest("hex");
const id = x => typeof x === "string" && /^[1-9][0-9]{0,14}$/.test(x);
const exactId = (x, expected) => Number.isSafeInteger(x) && String(x) === expected;
const sha = x => typeof x === "string" && /^[a-f0-9]{40}$/.test(x);
const digest = x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const demand = test => { if (!test) throw new Error("VM2_FINAL_SIGNED_WITNESS_REFUSED"); };

export function matchFinalVm2Artifact(expected, workflow, metadata, artifact) {
  demand(sha(expected?.sourceCommit) && id(expected?.runId) && id(expected?.artifactId));
  const source = expected.sourceCommit;
  const wr = artifact?.workflow_run;
  demand(Number.isSafeInteger(workflow?.id) && workflow.id > 0 &&
    workflow.path === workflowPath && workflow.state === "active" &&
    exactId(metadata?.id, expected.runId) && metadata.workflow_id === workflow.id &&
    metadata.path === workflowPath && metadata.run_attempt === 1 &&
    metadata.status === "completed" && metadata.conclusion === "success" &&
    metadata.head_sha === source && metadata.head_branch === "main" && metadata.event === "push" &&
    exactId(metadata.repository?.id, repoId) && exactId(metadata.head_repository?.id, repoId) &&
    exactId(artifact?.id, expected.artifactId) && artifact.name === "mcp-vm2-browser-only-off-signed-" + source &&
    artifact.expired === false && typeof artifact.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(artifact.digest) &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 &&
    artifact.size_in_bytes <= maxArchive + 1024 * 1024 &&
    exactId(wr?.id, expected.runId) && exactId(wr.repository_id, repoId) &&
    exactId(wr.head_repository_id, repoId) && wr.head_sha === source && wr.head_branch === "main");
  return { zipSha256: artifact.digest.slice(7), zipBytes: artifact.size_in_bytes };
}

/** Exact names emitted by vm2-browser-only-off.yml. The manifest's
 * ".json" suffix is not part of the detached bundle's name. */
export function readFinalVm2OffMemberNames(sourceCommit, listing) {
  demand(sha(sourceCommit) && typeof listing === "string" && listing.length <= 4096 && listing.endsWith("\n"));
  const names = {
    manifestName: "mcp-vm2-browser-only-off.manifest.json",
    bundleName: "mcp-vm2-browser-only-off.manifest.bundle.json",
    archiveName: "mcp-vm2-browser-only-off-" + sourceCommit + ".tar.gz",
  };
  const listed = listing.slice(0, -1).split("\n").sort();
  demand(JSON.stringify(listed) === JSON.stringify(Object.values(names).sort()));
  return Object.freeze(names);
}

async function rootPin(file) {
  demand(typeof file === "string" && isAbsolute(file));
  for (let p = file;; p = dirname(p)) {
    const s = await lstat(p);
    demand(s.uid === 0 && !(s.mode & 0o022) &&
      (p === file ? s.isFile() && s.nlink === 1 : s.isDirectory()));
    if (dirname(p) === p) break;
  }
}

// Ubuntu's official Info-ZIP package installs zipinfo as the sole hardlink
// to unzip. Do not relax the generic single-link pin used by gh/trust roots.
// Only this exact fixed pair is accepted, and never follow symlinks.
export async function verifySystemUnzipPin(stat = lstat) {
  const file = "/usr/bin/unzip";
  for (let p = dirname(file);; p = dirname(p)) {
    const s = await stat(p, { bigint: true });
    demand(s.isDirectory() && s.uid === 0n && s.gid === 0n && !(s.mode & 0o022n));
    if (dirname(p) === p) break;
  }
  const protectedExecutable = s => s.isFile() && s.uid === 0n && s.gid === 0n &&
    !(s.mode & 0o7022n) && (s.mode & 0o111n) !== 0n && s.size > 0n;
  // BigInt inode/device IDs avoid precision loss for high inode values.
  const identity = s => [s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(":");
  const s = await stat(file, { bigint: true });
  demand(protectedExecutable(s) && (s.nlink === 1n || s.nlink === 2n));
  if (s.nlink === 2n) {
    const alias = await stat("/usr/bin/zipinfo", { bigint: true });
    demand(protectedExecutable(alias) && alias.nlink === 2n && identity(alias) === identity(s));
  }
  return identity(s);
}

async function pinnedDigest(file, expected, maxBytes) {
  await rootPin(file);
  const s = await lstat(file);
  demand(digest(expected) && s.size > 0 && s.size <= maxBytes);
  demand(hash(await readFile(file)) === expected);
}

// Trusted caller supplies the exact final artifact ID from official upload metadata,
// never from the unsigned approval or the candidate. Pin paths/digests come from
// independently protected provisioning, not from a build artifact or its manifest.
// The only online authority is the workflow's ephemeral actions:read token.
// No installation, service start, credential creation, grant publication or Edge write.
export async function readFinalVm2OffArtifact(expected, { token, trustedRoot, trustedRootSha256, ghSha256, includeZipMetadata = false, includeRefusalPhase = false }) {
  let scratch, phase = "INPUT";
  try {
    demand(sha(expected?.sourceCommit) && id(expected?.runId) && id(expected?.artifactId));
    demand(typeof token === "string" && token.length >= 20 && token.length <= 4096 && !/[\r\n\0]/u.test(token));
    phase = "GH_PIN";
    await pinnedDigest(gh, ghSha256, 128 * 1024 * 1024);
    phase = "TRUST_ROOT_PIN";
    await pinnedDigest(trustedRoot, trustedRootSha256, 4 * 1024 * 1024);
    phase = "UNZIP_PIN";
    const unzipIdentity = await verifySystemUnzipPin();
    phase = "SCRATCH";
    scratch = await mkdtemp("/tmp/mcp-vm2-final-witness-");
    const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME:scratch, GH_CONFIG_DIR:scratch,
      GH_PROMPT_DISABLED:"1", GH_NO_UPDATE_NOTIFIER:"1", GH_NO_EXTENSION_UPDATE_NOTIFIER:"1" };
    const opts = { cwd:scratch, env, timeout:20_000, maxBuffer:512*1024 };
    const api = async (endpoint, maxBuffer=512*1024) => (await run(gh,
      ["api","--hostname","github.com","-H","X-GitHub-Api-Version: 2026-03-10",endpoint],
      { ...opts, env:{...env,GH_TOKEN:token}, maxBuffer, encoding:"buffer" })).stdout;
    const metadata = async () => {
      const [w,r,a] = await Promise.all([
        api("repos/"+repo+"/actions/workflows/vm2-browser-only-off.yml"),
        api("repos/"+repo+"/actions/runs/"+expected.runId),
        api("repos/"+repo+"/actions/artifacts/"+expected.artifactId)]);
      return matchFinalVm2Artifact(expected,JSON.parse(w),JSON.parse(r),JSON.parse(a));
    };
    phase = "GH_VERSION";
    demand(ghVersionSupportsVm2Verification((await run(gh,["--version"],opts)).stdout));
    phase = "ARTIFACT_METADATA";
    const first = await metadata();
    phase = "ZIP_DOWNLOAD";
    const zip = await api("repos/"+repo+"/actions/artifacts/"+expected.artifactId+"/zip",first.zipBytes+1);
    phase = "ZIP_INTEGRITY";
    demand(zip.length===first.zipBytes && hash(zip)===first.zipSha256);
    phase = "ZIP_WRITE";
    const zipFile=join(scratch,"package.zip");
    await writeFile(zipFile,zip,{flag:"wx",mode:0o400});
    phase = "ZIP_MEMBERS";
    const listed=(await run("/usr/bin/unzip",["-Z","-1",zipFile],{...opts,maxBuffer:4096})).stdout;
    const {manifestName,bundleName,archiveName}=readFinalVm2OffMemberNames(expected.sourceCommit,listed);
    // Extract only exact fixed filenames via stdout, never honor ZIP paths, permissions,
    // executable or symlink metadata. Limit output at the child boundary.
    const member = async (name,maxBuffer)=>(await run("/usr/bin/unzip",["-p",zipFile,name],
      {...opts,encoding:"buffer",maxBuffer})).stdout;
    phase = "MANIFEST";
    const manifestBytes=await member(manifestName,4096);
    const manifest=assertVm2OffManifest(manifestBytes,expected.sourceCommit);
    phase = "BUNDLE";
    const bundleBytes=await member(bundleName,256*1024);
    demand(bundleBytes.length>0 && bundleBytes.length<=256*1024);
    const manifestPath=join(scratch,manifestName);
    const bundlePath=join(scratch,bundleName);
    await writeFile(manifestPath,manifestBytes,{flag:"wx",mode:0o400});
    await writeFile(bundlePath,bundleBytes,{flag:"wx",mode:0o400});
    const policy={repositoryId:repoId,sourceCommit:expected.sourceCommit};
    phase = "ATTESTATION_CLI";
    const attest=await run(gh,githubAttestationArgs(manifestPath,bundlePath,trustedRoot,expected.sourceCommit),opts);
    phase = "ATTESTATION_CERT";
    const manifestSha256=hash(manifestBytes);
    demand(matchesVm2OffCertificate(JSON.parse(attest.stdout),policy,manifestSha256));
    phase = "ARCHIVE";
    const archive=await member(archiveName,manifest.archiveLength+1);
    demand(archive.length===manifest.archiveLength && hash(archive)===manifest.archiveSha256);
    // Verify protected pins and authenticated immutable metadata again after reading bytes.
    phase = "METADATA_RECHECK";
    const again=await metadata();
    demand(first.zipBytes===again.zipBytes && first.zipSha256===again.zipSha256);
    phase = "PIN_RECHECK";
    await Promise.all([pinnedDigest(gh,ghSha256,128*1024*1024),pinnedDigest(trustedRoot,trustedRootSha256,4*1024*1024)]);
    demand(await verifySystemUnzipPin() === unzipIdentity);
    const approvedArtifact=Object.freeze({repositoryId:repoId,sourceCommit:expected.sourceCommit,archiveLength:manifest.archiveLength,
      archiveSha256:manifest.archiveSha256,manifestSha256,bundleSha256:hash(bundleBytes),
      runId:expected.runId,runAttempt:1,artifactId:expected.artifactId});
    return includeZipMetadata ? Object.freeze({approvedArtifact,zipLength:first.zipBytes,zipSha256:first.zipSha256}) : approvedArtifact;
  } catch { throw new Error("VM2_FINAL_SIGNED_WITNESS_REFUSED"+(includeRefusalPhase===true?"_"+phase:"")); }
  finally { if(scratch) await rm(scratch,{recursive:true,force:true}); }
}
