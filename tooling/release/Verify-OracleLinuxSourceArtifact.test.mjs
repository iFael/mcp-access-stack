import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verifyOracleSourceArtifact } from "./Verify-OracleLinuxSourceArtifact.mjs";

const sha = "a".repeat(40);
const ci = "38157605386";
const name = "oracle-linux-source-" + sha + ".tar.gz";
const source = Buffer.from("synthetic git archive fixture");
const digest = createHash("sha256").update(source).digest("hex");
const manifest = {
  schemaVersion: 1, product: "mcp-access-stack", kind: "source-archive",
  sourceCommit: sha, ciRunId: ci, artifactName: name, artifactSha256: digest,
};
const valid = () => ({
  source, checksum: digest + "  " + name + "\n",
  manifest, archiveName: name, expectedSha: sha, expectedCiRun: ci,
});

test("accepts an exact archive checksum and pinned provenance manifest", () => {
  assert.deepEqual(verifyOracleSourceArtifact(valid()), {
    status: "verified", sourceCommit: sha, ciRunId: ci,
  });
});

test("rejects tampering, truncated archives and wrong checksum", () => {
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), source: Buffer.from("tampered") }),
    /SOURCE_CHECKSUM_MISMATCH/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), source: Buffer.alloc(0) }),
    /SOURCE_ARCHIVE_INVALID/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), checksum: digest + "  other.tar.gz\n" }),
    /SOURCE_CHECKSUM_MISMATCH/);
});

test("rejects different commit, CI, artifact name, or unexpected manifest fields", () => {
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), expectedSha: "b".repeat(40) }),
    /SOURCE_ARCHIVE_INVALID/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), expectedCiRun: "12" }),
    /SOURCE_MANIFEST_MISMATCH/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), archiveName: "../" + name }),
    /SOURCE_ARCHIVE_INVALID/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), manifest: { ...manifest, extra: "ignored?" } }),
    /SOURCE_MANIFEST_MISMATCH/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), manifest: { ...manifest, kind: "runtime" } }),
    /SOURCE_MANIFEST_MISMATCH/);
});

test("fails closed on malformed identity and manifest", () => {
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), expectedSha: sha + "x" }),
    /EXPECTED_IDENTITY_INVALID/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), expectedCiRun: "0" }),
    /EXPECTED_IDENTITY_INVALID/);
  assert.throws(() => verifyOracleSourceArtifact({ ...valid(), manifest: null }),
    /SOURCE_MANIFEST_MISMATCH/);
});

test("Oracle-only workflow enforces existing tag, main CAS and successful CI", () => {
  const workflow = readFileSync(".github/workflows/oracle-linux-only-distribution.yml", "utf8").replace(/\r\n/g, "\n");
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(?:push|workflow_run|schedule):/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /RELEASE_TAG/);
  assert.match(workflow, /-oracle/);
  assert.match(workflow, /git\/ref\/tags\/\$RELEASE_TAG/);
  assert.match(workflow, /tag_sha.*EXPECTED_SHA/);
  assert.match(workflow, /CI_RUN_ID/);
  assert.match(workflow, /head_branch == "main"/);
  assert.match(workflow, /conclusion == "success"/);
  assert.match(workflow, /workflow_id == \$id/);
  assert.match(workflow, /git\/ref\/heads\/main/g);
  assert.match(workflow, /duplicate_count/);
  assert.match(workflow, /inputs\.operation_id/);
  assert.match(workflow, /GITHUB_RUN_ATTEMPT.*"1"/);
  assert.match(workflow, /startswith\(\$title \+ " \["\)/);
  assert.match(workflow, /commit:\$EXPECTED_SHA/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /git archive --format=tar/);
  assert.match(workflow, /gzip -n/);
  assert.match(workflow, /Verify-OracleLinuxSourceArtifact\.mjs/);
  assert.equal(workflow.includes("actions/attest@"),false);
  assert.match(workflow, /actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02/);
  assert.match(workflow, /gh release create "\$RELEASE_TAG"/);
  assert.match(workflow, /--verify-tag --prerelease/);
  assert.match(workflow, /^  publish:\n    needs: \[preflight, package\]$/m);
  assert.match(workflow, /environment: public-release/);
  assert.match(workflow, /^      contents: write$/m);
  assert.doesNotMatch(workflow, /\bgh workflow run\b|\bnpx wrangler\b|npm run deploy\b/);
  assert.doesNotMatch(workflow, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|MCP_CONTRACT_PREPARE_TOKEN|MCP_OWNER_TOKEN/);
});

test("typed public release workflow pins main, lightweight tag and stable run UUID",()=>{
  const release=readFileSync(".github/workflows/release.yml","utf8").replace(/\r\n/g,"\n");
  assert.match(release,/run-name: .*mcp-release-/u);
  assert.match(release,/expected_main_sha:/u);
  assert.match(release,/operation_id:/u);
  assert.match(release,/environment: public-release/u);
  assert.match(release,/GITHUB_SHA.*EXPECTED_MAIN_SHA/u);
  assert.match(release,/git\/ref\/tags\/\$RELEASE_TAG/u);
  assert.match(release,/commit:\$EXPECTED_MAIN_SHA/u);
  assert.match(release,/GITHUB_RUN_ATTEMPT.*"1"/u);
  assert.match(release,/\[\[ "\$OPERATION_ID" =~ /u);
});

test("typed public signing phase is isolated from Edge mutation and legacy full release stays intact",()=>{
  const release=readFileSync(".github/workflows/release.yml","utf8").replace(/\r\n/g,"\n");
  assert.match(release,/release_mode:/u);
  assert.match(release,/default: full/u);
  assert.match(release,/build_publish/u);
  assert.match(release,/\[\[ "\$RELEASE_MODE" == "build_publish" \]\]/u);
  const edge=release.slice(release.indexOf("\n  edge:"),release.indexOf("\n  publish:"));
  const publish=release.slice(release.indexOf("\n  publish:"));
  assert.match(edge,/inputs\.release_mode != 'build_publish'/u);
  assert.match(publish,/always\(\)/u);
  assert.match(publish,/needs\.metadata\.result == 'success'/u);
  assert.match(publish,/needs\.package\.result == 'success'/u);
  assert.match(publish,/needs\['unix-packages'\]\.result == 'success'/u);
  assert.match(publish,/needs\.edge\.result == 'success'/u);
  assert.match(publish,/needs\.edge\.result == 'skipped'/u);
});

test("only Edge releases require the Cloudflare deployment token and owner credentials", () => {
  const release = readFileSync(".github/workflows/release.yml", "utf8").replace(/\r\n/g, "\n");
  const signing = release.slice(release.indexOf("\n  signing-preflight:"), release.indexOf("\n  metadata:"));
  const edge = release.slice(release.indexOf("\n  edge:"), release.indexOf("\n  publish:"));
  const gatedStep = "\n      - name: Require Cloudflare deployment token only for Edge release\n";
  const existingStep = "\n      - name: Require legacy Edge credentials only for Edge release\n";
  const conditional = signing.slice(signing.indexOf(gatedStep), signing.indexOf(existingStep));
  const existing = signing.slice(signing.indexOf(existingStep));
  const edgeIf = edge.split("\n").find(line => line.startsWith("    if: "));
  assert.equal(edgeIf, "    if: ${{ github.event_name != 'workflow_dispatch' || inputs.release_mode != 'build_publish' }}");
  assert.ok(conditional.includes("\n    " + edgeIf + "\n"));
  assert.ok(conditional.includes("\n          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}"));
  assert.ok(conditional.includes('test -n "$CLOUDFLARE_API_TOKEN"'));
  assert.equal((signing.match(/secrets\.CLOUDFLARE_API_TOKEN\b/gu) ?? []).length, 1);
  assert.doesNotMatch(existing, /CLOUDFLARE_API_TOKEN/u);
  assert.ok(existing.includes("\n    " + edgeIf + "\n"));
  assert.ok(existing.includes("\n          CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}"));
  assert.ok(existing.includes("\n          MCP_OWNER_TOKEN: ${{ secrets.MCP_OWNER_TOKEN }}"));
  assert.ok(existing.includes('test -n "$CLOUDFLARE_ACCOUNT_ID"'));
  assert.ok(existing.includes('test -n "$MCP_OWNER_TOKEN"'));
});

test("reserved Oracle-only tags cannot invoke the existing public Edge release jobs", () => {
  const release = readFileSync(".github/workflows/release.yml", "utf8").replace(/\r\n/g, "\n");
  const reserved = "if: " + "$" +
    "{{ inputs.release_mode != 'verify_provenance' && !contains(github.ref_name, '-oracle.') && !contains(inputs.tag, '-oracle.') && !contains(github.ref_name, '-companion.') && !contains(inputs.tag, '-companion.') && ";
  assert.ok(release.includes(reserved), "Oracle-only and Companion-only tags must remain excluded");
  const connectorGate = "((!contains(github.ref_name, '-connector.') && !contains(inputs.tag, '-connector.')) || " +
    "(github.event_name == 'workflow_dispatch' && inputs.release_mode == 'build_publish' && inputs.operation_id != '')) }}";
  assert.ok(release.includes(reserved + connectorGate),
    "connector-only tags must skip push-triggered deployment and permit only typed build_publish");
  assert.ok(release.includes('  push:\n    tags:\n      - "v*"'));
  assert.ok(release.includes("github.event_name != 'workflow_dispatch' || inputs.release_mode != 'build_publish'"));
  assert.match(release, /metadata:\n\s+needs: signing-preflight/);
  assert.match(release, /edge:\n\s+needs:/);
  assert.match(release, /publish:\n\s+needs:/);
});

test("typed publication rechecks the pinned source and tag between attestation and publishing", () => {
  const release = readFileSync(".github/workflows/release.yml", "utf8").replace(/\r\n/g, "\n");
  const signing = release.slice(release.indexOf("\n  signing-preflight:"), release.indexOf("\n  metadata:"));
  const metadata = release.slice(release.indexOf("\n  metadata:"), release.indexOf("\n  package:"));
  const publish = release.slice(release.indexOf("\n  publish:"));
  assert.ok(signing.includes("github.event_name == 'workflow_dispatch' && (inputs.release_mode == 'build_publish' || inputs.operation_id != '')"));
  assert.ok(signing.includes('main_sha="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main"'));
  assert.ok(signing.includes('[[ "$main_sha" == "$EXPECTED_MAIN_SHA" ]]'));
  assert.ok(metadata.includes('tag_commit="$(git rev-parse "$tag^{commit}")"'));
  assert.ok(metadata.includes('test "$tag_commit" = "$commit"'));
  assert.ok(metadata.includes('[[ "$commit" == "$EXPECTED_MAIN_SHA" && "$GITHUB_SHA" == "$EXPECTED_MAIN_SHA" ]]'));

  const hash = publish.indexOf("      - name: Hash the exact typed public release package set\n");
  const attest = publish.indexOf("      - name: Attest exact typed public release packages\n");
  const check = publish.indexOf("      - name: Recheck typed release tag before publication\n");
  const create = publish.indexOf("      - name: Publish immutable GitHub Release\n");
  assert.ok(hash >= 0 && hash < attest && attest < check && check < create);
  const recheck = publish.slice(check, create);
  assert.ok(recheck.includes("github.event_name == 'workflow_dispatch' && inputs.release_mode == 'build_publish'"));
  assert.ok(recheck.includes('[[ "$GITHUB_REF" == "refs/heads/main" && "$GITHUB_RUN_ATTEMPT" == "1" ]]'));
  assert.ok(recheck.includes('[[ "$GITHUB_SHA" == "$EXPECTED_MAIN_SHA" && "$SOURCE_COMMIT" == "$EXPECTED_MAIN_SHA" ]]'));
  for (const step of [signing, recheck]) {
    assert.ok(step.includes("set -euo pipefail"));
    assert.ok(step.includes('tag_object="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$RELEASE_TAG"'));
    assert.ok(step.includes('[[ "$tag_object" == "commit:$EXPECTED_MAIN_SHA" ]]'));
    assert.doesNotMatch(step, /continue-on-error: true/u);
  }
});
