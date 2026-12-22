import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, TextDecoder } from "node:util";

const run = promisify(execFile);
const repository = "iFael/mcp-access-stack";
const sourceRef = "refs/heads/main";
const signerUri = "https://github.com/" + repository + "/.github/workflows/vm2-browser-only-off.yml@" + sourceRef;
const issuer = "https://token.actions.githubusercontent.com";
const predicate = "https://slsa.dev/provenance/v1";
const sha = /^[a-f0-9]{40}(?![\s\S])/u;
const digest = /^[a-f0-9]{64}(?![\s\S])/u;
const limit = 128 * 1024 * 1024;
const policyRoot = "/etc/mcp-vm2/off-artifact-verifier";
const manifestName = "mcp-vm2-browser-only-off.manifest.json";
const trustRootName = "trusted_root.jsonl";
const ghPath = "/usr/bin/gh";
const checksum = bytes => createHash("sha256").update(bytes).digest("hex");

function fail(code) { throw new Error(code); }
function archiveName(sourceCommit) { return "mcp-vm2-browser-only-off-" + sourceCommit + ".tar.gz"; }
function pinnedPolicy(value) {
  return value && Object.keys(value).length === 2 &&
    typeof value.sourceCommit === "string" && sha.test(value.sourceCommit) &&
    typeof value.repositoryId === "string" && /^[1-9][0-9]{0,19}(?![\s\S])/u.test(value.repositoryId);
}

export function vm2OffManifest(sourceCommit, archive) {
  if (typeof sourceCommit !== "string" || !sha.test(sourceCommit) ||
      !Number.isSafeInteger(archive?.size) || archive.size < 1 || archive.size > limit ||
      typeof archive.sha256 !== "string" || !digest.test(archive.sha256)) fail("VM2_OFF_MANIFEST_INVALID");
  return {
    schemaVersion: 1, kind: "mcp-vm2-browser-only-off", target: "auxiliary",
    runtime: "browser-only-node-linux-x64", activation: "off", sourceCommit,
    archiveName: archiveName(sourceCommit), archiveLength: archive.size, archiveSha256: archive.sha256,
  };
}

export function assertVm2OffManifest(bytes, sourceCommit) {
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const canonical = vm2OffManifest(sourceCommit, { size: parsed.archiveLength, sha256: parsed.archiveSha256 });
    if (Buffer.from(JSON.stringify(canonical) + "\n").equals(bytes)) return canonical;
  } catch { /* Malformed input is not an install candidate. */ }
  fail("VM2_OFF_MANIFEST_INVALID");
}

// v2.102.0 fixed exact source-ref comparison. Keep the explicit
// case-sensitive certificate check as defense in depth.
export function ghVersionSupportsVm2Verification(output) {
  const version = typeof output === "string" &&
    /^gh version 2\.([0-9]{1,4})\.([0-9]{1,4})(?: \([^\r\n]+\))?(?:\r?\n|$)/u.exec(output);
  return Boolean(version && Number(version[1]) >= 102);
}

export function githubAttestationArgs(manifest, bundle, trustedRoot, sourceCommit) {
  if (typeof sourceCommit !== "string" || !sha.test(sourceCommit)) fail("VM2_OFF_POLICY_INVALID");
  if (![manifest, bundle, trustedRoot].every(path => typeof path === "string" && isAbsolute(path))) {
    fail("VM2_OFF_POLICY_INVALID");
  }
  return [
    "attestation", "verify", manifest, "--repo", repository, "--hostname", "github.com",
    "--bundle", bundle, "--custom-trusted-root", trustedRoot,
    "--cert-oidc-issuer", issuer, "--cert-identity", signerUri,
    "--source-ref", sourceRef, "--source-digest", sourceCommit, "--signer-digest", sourceCommit,
    "--deny-self-hosted-runners", "--digest-alg", "sha256", "--predicate-type", predicate, "--format", "json",
  ];
}

// Only call on output of the pinned, successful official CLI invocation.
// Certificate extensions come from the trusted issuer, not workflow predicate values.
export function matchesVm2OffCertificate(results, policy, manifestSha256) {
  if (!pinnedPolicy(policy) || !Array.isArray(results) || !digest.test(manifestSha256 ?? "")) return false;
  return results.some(entry => {
    const { signature, statement } = entry?.verificationResult ?? {};
    const cert = signature?.certificate;
    return cert?.issuer === issuer &&
      cert.subjectAlternativeName === signerUri &&
      cert.buildSignerURI === signerUri && cert.buildSignerDigest === policy.sourceCommit &&
      cert.sourceRepositoryURI === "https://github.com/" + repository &&
      cert.sourceRepositoryIdentifier === policy.repositoryId && cert.sourceRepositoryRef === sourceRef &&
      cert.sourceRepositoryDigest === policy.sourceCommit &&
      cert.runnerEnvironment === "github-hosted" && cert.buildTrigger === "push" &&
      statement?.predicateType === predicate && Array.isArray(statement.subject) &&
      statement.subject.length === 1 && statement.subject[0]?.digest?.sha256 === manifestSha256;
  });
}

async function withBoundedFile(path, maxBytes, read) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maxBytes) fail("VM2_OFF_FILE_INVALID");
    const input = file.createReadStream({ autoClose: false, start: 0, end: maxBytes - 1 });
    const result = await read(input);
    const after = await file.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        after.nlink !== 1 || result.size !== before.size) fail("VM2_OFF_FILE_INVALID");
    return result.value;
  } finally {
    await file.close();
  }
}

async function readSmallFile(path, maxBytes) {
  return withBoundedFile(path, maxBytes, async input => {
    let size = 0;
    const chunks = [];
    for await (const chunk of input) { size += chunk.length; chunks.push(chunk); }
    return { size, value: Buffer.concat(chunks, size) };
  });
}

export async function archiveDigest(path) {
  return withBoundedFile(path, limit, async input => {
    let size = 0;
    const hash = createHash("sha256");
    for await (const chunk of input) { size += chunk.length; hash.update(chunk); }
    return { size, value: { size, sha256: hash.digest("hex") } };
  });
}

async function assertRootOwned(path) {
  let current = path;
  for (;;) {
    const info = await lstat(current);
    if ((current === path ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) ||
        info.uid !== 0 || (info.mode & 0o022) !== 0) fail("VM2_OFF_TRUST_UNAVAILABLE");
    const parent = dirname(current);
    if (current === parent) return;
    current = parent;
  }
}

// Builds the exact two producer files in a new directory, never sends them
// anywhere. The trusted build must separately enforce clean checkout / main
// identity and attest ONLY the returned manifest bytes (one SLSA subject).
export async function prepareVm2OffArtifact(checkout, outputDirectory, sourceCommit) {
  if (process.platform !== "linux" || process.arch !== "x64" || !sha.test(sourceCommit ?? "")) {
    fail("VM2_OFF_BUILD_PLATFORM_OR_COMMIT_INVALID");
  }
  const root = await realpath(checkout);
  const requestedOutput = resolve(outputDirectory);
  const parent = await realpath(dirname(requestedOutput));
  const output = join(parent, basename(requestedOutput));
  if (output === root || output.startsWith(root + "/")) fail("VM2_OFF_OUTPUT_MUST_BE_OUTSIDE_CHECKOUT");
  const { browserOnlyVm2OffEntrypoints, stageBrowserOnlyWorkerArtifact, verifyBrowserOnlyWorkerFixture } =
    await import("./stage-browser-only-worker-artifact.mjs");
  const lockSha256 = checksum(await readSmallFile(join(root, "package-lock.json"), 8 * 1024 * 1024));
  const worker = JSON.parse(await readSmallFile(join(root, "services/browser-worker/package.json"), 32 * 1024));
  const offEntrypointSha256 = Object.fromEntries(await Promise.all(browserOnlyVm2OffEntrypoints.map(async path =>
    [path, checksum(await readSmallFile(join(root, path), 512 * 1024))])));
  const scratch = await mkdtemp("/tmp/mcp-vm2-off-build-");
  let ownOutput = false;
  try {
    const release = join(scratch, "runtime");
    await stageBrowserOnlyWorkerArtifact(root, release, { includeGateway: true, sourceCommit });
    if (!await verifyBrowserOnlyWorkerFixture(release, { sourceCommit, workerVersion: worker.version, lockSha256, offEntrypointSha256 })) {
      fail("VM2_OFF_BUILD_CLOSURE_INVALID");
    }
    await mkdir(output, { mode: 0o700 });
    ownOutput = true;
    const archive = join(output, archiveName(sourceCommit));
    await run("/usr/bin/tar", [
      "--format=posix", "--sort=name", "--numeric-owner", "--owner=0", "--group=0",
      "--mtime=@0", "--pax-option=delete=atime,delete=ctime", "-czf", archive, "-C", release, ".",
    ], { env: { PATH: "/usr/bin:/bin", LANG: "C" }, timeout: 90_000, maxBuffer: 64 * 1024 });
    const manifest = vm2OffManifest(sourceCommit, await archiveDigest(archive));
    await writeFile(join(output, manifestName), JSON.stringify(manifest) + "\n", { flag: "wx", mode: 0o600 });
    return { status: "unsigned-off-artifact-prepared", manifest };
  } catch (error) {
    if (ownOutput) await rm(output, { force: true, recursive: true });
    throw error;
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}

// Operator/workflow must provision the CLI, numeric repo ID, exact source
// commit and current official Sigstore trust root independently of downloads.
// This command authenticates immutable bytes only. It has no extract/exec,
// enrollment, install or service action and no alternate verification path.
export async function verifyVm2OffArtifact(candidateDirectory, next = null) {
  try {
    const policyPath = join(policyRoot, "policy.v1.json");
    const trustedRoot = join(policyRoot, trustRootName);
    await Promise.all([assertRootOwned(policyPath), assertRootOwned(trustedRoot), assertRootOwned(ghPath)]);
    const policy = JSON.parse(await readSmallFile(policyPath, 4096));
    if (!pinnedPolicy(policy)) fail("VM2_OFF_POLICY_INVALID");
    // Only the authenticated root maintenance wrapper may select another
    // signed source; the trust root/repository/signer/ref are never replaced.
    if (next !== null) {
      if (process.getuid?.() !== 0 || !sha.test(next.prior) || !sha.test(next.source) ||
          policy.repositoryId !== "1379020190" || policy.sourceCommit !== next.prior || next.source === next.prior)
        fail("VM2_OFF_POLICY_INVALID");
      policy.sourceCommit = next.source;
    }
    const directory = resolve(candidateDirectory);
    const manifestBytes = await readSmallFile(join(directory, manifestName), 4096);
    const manifest = assertVm2OffManifest(manifestBytes, policy.sourceCommit);
    const bundleBytes = await readSmallFile(join(directory, "mcp-vm2-browser-only-off.manifest.bundle.json"), 256 * 1024);
    const scratch = await mkdtemp("/tmp/mcp-vm2-off-verify-");
    try {
      const subject = join(scratch, manifestName);
      const bundle = join(scratch, "bundle.json");
      // One private immutable snapshot per input; CLI cannot verify different
      // manifest bytes than those parsed to bind the archive digest/target.
      await writeFile(subject, manifestBytes, { flag: "wx", mode: 0o400 });
      await writeFile(bundle, bundleBytes, { flag: "wx", mode: 0o400 });
      const options = {
        cwd: scratch,
        env: { HOME: scratch, GH_CONFIG_DIR: scratch, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", PATH: "/usr/bin:/bin", LANG: "C" },
        timeout: 20_000, maxBuffer: 512 * 1024,
      };
      const version = await run(ghPath, ["--version"], { ...options, timeout: 5_000, maxBuffer: 4096 });
      if (!ghVersionSupportsVm2Verification(version.stdout)) fail("VM2_OFF_GH_UNSUPPORTED");
      const { stdout } = await run(ghPath, githubAttestationArgs(subject, bundle, trustedRoot, policy.sourceCommit), options);
      if (!matchesVm2OffCertificate(JSON.parse(stdout), policy, checksum(manifestBytes))) fail("VM2_OFF_ATTESTATION_INVALID");
      const archive = await archiveDigest(join(directory, manifest.archiveName));
      if (archive.size !== manifest.archiveLength || archive.sha256 !== manifest.archiveSha256) fail("VM2_OFF_ARCHIVE_INVALID");
      return { status: "verified-off-artifact-only", ...manifest };
    } finally {
      await rm(scratch, { force: true, recursive: true });
    }
  } catch {
    // No raw certificate, config or CLI output in logs; never retry via hash-only.
    fail("VM2_OFF_ARTIFACT_NOT_VERIFIED");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const result = args[0] === "build" && args.length === 4 ?
      await prepareVm2OffArtifact(args[1], args[2], args[3]) :
      args[0] === "verify" && args.length === 2 ? await verifyVm2OffArtifact(args[1]) :
      args[0] === "verify-next" && args.length === 4 ?
        await verifyVm2OffArtifact(args[1], { prior: args[2], source: args[3] }) : fail("VM2_OFF_ARGS_INVALID");
    console.log(JSON.stringify(result));
  } catch {
    console.error("VM2_OFF_ARTIFACT_OPERATION_REFUSED");
    process.exitCode = 1;
  }
}
