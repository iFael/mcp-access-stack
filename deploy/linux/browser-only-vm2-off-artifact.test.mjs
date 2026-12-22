import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import {
  archiveDigest, ghVersionSupportsVm2Verification, prepareVm2OffArtifact, verifyVm2OffArtifact, assertVm2OffManifest, githubAttestationArgs, matchesVm2OffCertificate, vm2OffManifest,
} from "./browser-only-vm2-off-artifact.mjs";

const sourceCommit = "b".repeat(40);
const policy = { sourceCommit, repositoryId: "123456789" };
const artifact = { size: 14, sha256: "c".repeat(64) };
const attestedWorkflow = "https://github.com/iFael/mcp-access-stack/.github/workflows/vm2-browser-only-off.yml@refs/heads/main";
const predicateType = "https://slsa.dev/provenance/v1";
const issuer = "https://token.actions.githubusercontent.com";

test("artifact metadata binds precisely the archive, SHA and inactive auxiliary runtime", () => {
  const manifest = vm2OffManifest(sourceCommit, artifact);
  assert.equal(manifest.target, "auxiliary");
  assert.equal(manifest.runtime, "browser-only-node-linux-x64");
  assert.equal(manifest.activation, "off");
  assert.equal(manifest.archiveName, "mcp-vm2-browser-only-off-" + sourceCommit + ".tar.gz");
  const toBytes = value => Buffer.from(JSON.stringify(value) + "\n");
  assert.deepEqual(assertVm2OffManifest(toBytes(manifest), sourceCommit), manifest);
  for (const change of [
    { target: "primary" }, { runtime: "oracle" }, { activation: "auto" }, { sourceCommit: "a".repeat(40) },
    { archiveName: "../../target" }, { archiveLength: 0 }, { archiveSha256: "f".repeat(63) },
    { authority: "enroll" },
  ]) assert.throws(() => assertVm2OffManifest(toBytes({ ...manifest, ...change }), sourceCommit), /MANIFEST_INVALID/u);
  // Duplicate JSON field, even with the same value, must not survive validation.
  assert.throws(() => assertVm2OffManifest(Buffer.from(JSON.stringify(manifest).replace(
    '"target":"auxiliary"', '"target":"auxiliary","target":"auxiliary"') + "\n"), sourceCommit), /MANIFEST_INVALID/u);
});

test("offline official CLI argv fixes provenance policy instead of trusting candidate arguments", () => {
  assert.deepEqual(githubAttestationArgs("/in/subject", "/in/bundle", "/independent/root", sourceCommit), [
    "attestation", "verify", "/in/subject", "--repo", "iFael/mcp-access-stack", "--hostname", "github.com",
    "--bundle", "/in/bundle", "--custom-trusted-root", "/independent/root",
    "--cert-oidc-issuer", issuer, "--cert-identity", attestedWorkflow,
    "--source-ref", "refs/heads/main", "--source-digest", sourceCommit, "--signer-digest", sourceCommit,
    "--deny-self-hosted-runners", "--digest-alg", "sha256", "--predicate-type", predicateType, "--format", "json",
  ]);
  assert.throws(() => githubAttestationArgs("/in/subject", "/in/bundle", "/trusted/root", "--repo=wrong"), /POLICY_INVALID/u);
});

test("checks only authenticated certificate fields and the exact digest of the signed manifest", () => {
  const manifestSha256 = "a".repeat(64);
  // Synthetic values in the documented gh 2.102.0 / sigstore-go 1.3.0
  // certificate.Summary shape, NOT an attestation or verified bundle.
  const certificate = {
    issuer, subjectAlternativeName: attestedWorkflow, buildSignerURI: attestedWorkflow,
    buildSignerDigest: sourceCommit, runnerEnvironment: "github-hosted", buildTrigger: "push",
    sourceRepositoryURI: "https://github.com/iFael/mcp-access-stack", sourceRepositoryDigest: sourceCommit,
    sourceRepositoryRef: "refs/heads/main", sourceRepositoryIdentifier: policy.repositoryId,
  };
  const statement = { predicateType, subject: [{ name: "manifest.json", digest: { sha256: manifestSha256 } }] };
  const project = (cert = certificate, stmt = statement) =>
    [{ verificationResult: { signature: { certificate: cert }, statement: stmt } }];
  assert.equal(matchesVm2OffCertificate(project(), policy, manifestSha256), true);
  for (const change of [
    { issuer: "https://not-github.invalid" }, { sourceRepositoryURI: "https://github.com/iFael/related" },
    { sourceRepositoryIdentifier: "111111111" }, { sourceRepositoryRef: "refs/heads/MAIN" },
    { sourceRepositoryDigest: "d".repeat(40) }, { buildSignerDigest: "d".repeat(40) },
    { runnerEnvironment: "self-hosted" }, { buildTrigger: "pull_request" },
    { buildSignerURI: attestedWorkflow.replace("vm2-browser-only-off", "release") },
    { subjectAlternativeName: attestedWorkflow.replace("vm2-browser-only-off", "release") },
    { subjectAlternativeName: { type: "URI", value: attestedWorkflow } },
  ]) assert.equal(matchesVm2OffCertificate(project({ ...certificate, ...change }), policy, manifestSha256), false);
  assert.equal(matchesVm2OffCertificate(project(certificate, { ...statement,
    subject: [{ digest: { sha256: "f".repeat(64) } }], predicate: { sha256: manifestSha256 },
  }), policy, manifestSha256), false);
  assert.equal(matchesVm2OffCertificate(project(certificate, { ...statement,
    subject: [...statement.subject, ...statement.subject],
  }), policy, manifestSha256), false);
  assert.equal(matchesVm2OffCertificate([{ attestation: { certificate, statement } }], policy, manifestSha256), false);
});

test("archive bytes are read without creating, extracting or following links", async t => {
  const directory = await mkdtemp(join(tmpdir(), "vm2-off-archive.test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "archive.tar.gz");
  const bytes = Buffer.from("not an archive, digest admission must be strictly read-only");
  await writeFile(path, bytes);
  assert.deepEqual(await archiveDigest(path), { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  await symlink(path, join(directory, "symlink"));
  await assert.rejects(archiveDigest(join(directory, "symlink")));
  assert.deepEqual((await readdir(directory)).sort(), ["archive.tar.gz", "symlink"]);
});

test("verification requires a GitHub CLI at or after the exact ref matching fix", () => {
  assert.equal(ghVersionSupportsVm2Verification("gh version 2.45.0 (2025-07-18 Ubuntu 2.45.0-1ubuntu0.3)\n"), false);
  assert.equal(ghVersionSupportsVm2Verification("gh version 2.101.0 (2026-09-23)\n"), false);
  assert.equal(ghVersionSupportsVm2Verification("gh version 2.102.0 (2026-09-30)\n"), true);
  assert.equal(ghVersionSupportsVm2Verification("gh version 2.108.0 (2026-12-16)\n"), true);
  assert.equal(ghVersionSupportsVm2Verification("gh version 2.102.0-beta.1\n"), false);
});

// This additional PR gate uses the actual compiled workspace. It creates no
// signed output, and a successful package cannot become a verified candidate.
if (process.env.MCP_TEST_VM2_OFF_ARTIFACT_BUILD === "1") test("packs the actual existing B runtime without publishing or activating", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "mcp-vm2-off-artifact-build-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const output = join(scratch, "out");
  const build = await prepareVm2OffArtifact(fileURLToPath(new URL("../..", import.meta.url)), output, sourceCommit);
  assert.equal(build.status, "unsigned-off-artifact-prepared");
  const files = await readdir(output);
  assert.deepEqual(files.sort(), ["mcp-vm2-browser-only-off.manifest.json", build.manifest.archiveName].sort());
  const index = execFileSync("/usr/bin/tar", ["-tzf", join(output, build.manifest.archiveName)],
    { encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }).split("\n");
  assert.ok(index.includes("./services/mcp-gateway/dist/browser-only-vm2-cli.js"));
  assert.ok(index.includes("./deploy/linux/browser-only-native-group/manifest.json"));
  assert.ok(index.every(path => !path.includes("edge-connector-cli.js") && !path.includes(".local-browsers/") && !path.endsWith(".service")));
  await assert.rejects(verifyVm2OffArtifact(output), /VM2_OFF_ARTIFACT_NOT_VERIFIED/u);
  assert.deepEqual((await readdir(output)).sort(), files);
});
