import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { vm2OffManifest } from "./browser-only-vm2-off-artifact.mjs";

const workflowUrl = new URL("../../.github/workflows/vm2-browser-only-off.yml", import.meta.url);
const sha = "b".repeat(40);
async function workflow() { return parse(await readFile(workflowUrl, "utf8")); }

test("only the protected signing job can write an attestation, after a default-off main gate", async () => {
  const lane = await workflow();
  assert.deepEqual(lane.on, { push: { branches: ["main"] } });
  assert.deepEqual(lane.permissions, {});
  assert.deepEqual(Object.keys(lane.jobs), ["preflight", "bundle", "authorize_attestation", "attest"]);
  const { preflight, bundle, authorize_attestation, attest } = lane.jobs;
  assert.deepEqual(preflight.permissions, { actions: "read", contents: "read" });
  assert.equal(preflight.environment, undefined);
  for (const pin of ["MCP_VM2_OFF_ENABLED", "MCP_VM2_OFF_REPOSITORY_ID"]) {
    assert.match(preflight.if, new RegExp("vars[.]" + pin, "u"));
  }
  for (const pin of ["MCP_VM2_OFF_ENVIRONMENT_ID", "MCP_VM2_OFF_BRANCH_POLICY_ID", "MCP_VM2_OFF_REVIEWER_ID"]) {
    assert.doesNotMatch(preflight.if, new RegExp("vars[.]" + pin, "u"));
    assert.match(authorize_attestation.if, new RegExp("vars[.]" + pin, "u"));
  }
  assert.equal(preflight.outputs.environment_name, undefined);
  assert.equal(preflight.steps.at(-1).id, "ci");
  assert.deepEqual(bundle.needs, "preflight");
  assert.deepEqual(bundle.permissions, { contents: "read" });
  assert.equal(bundle.environment, undefined);
  assert.deepEqual(authorize_attestation.needs, ["preflight", "bundle"]);
  assert.deepEqual(authorize_attestation.permissions, { actions: "read", contents: "read" });
  assert.equal(authorize_attestation.environment, undefined);
  assert.deepEqual(attest.environment, { name: "${{ needs.authorize_attestation.outputs.environment_name }}" });
  assert.equal(attest.if, "needs.authorize_attestation.outputs.environment_name == 'vm2-off-attestation'");
  assert.equal(authorize_attestation.outputs.environment_name, "${{ steps.authorize_reference.outputs.name }}");
  assert.equal(authorize_attestation.steps.at(-1).id, "authorize_reference");
  assert.match(authorize_attestation.steps.at(-1).run, /name=vm2-off-attestation/u);
  assert.deepEqual(attest.permissions, { actions: "read", contents: "read", "id-token": "write", attestations: "write" });
  assert.deepEqual(attest.needs, ["preflight", "bundle", "authorize_attestation"]);
  const optional = "${{ vars.MCP_VM2_CI_BINDING_ENABLED == 'true' }}";
  assert.deepEqual(attest.steps.filter(step => step.uses && step.if !== optional).map(step => step.uses.split("@")[0]),
    ["actions/download-artifact", "actions/attest", "actions/upload-artifact"]);
  assert.deepEqual(attest.steps.filter(step => step.uses && step.if === optional).map(step => step.uses.split("@")[0]),
    ["actions/attest", "actions/upload-artifact"]);
  assert.match(attest.steps[0].run, /environments\/vm2-off-attestation/u);
  const approvals = attest.steps.findIndex(step => step.id === "owner_approval");
  const validation = attest.steps.findIndex(step => step.id === "artifact_check");
  const signature = attest.steps.findIndex(step => step.id === "signature");
  assert.ok(approvals >= 1 && validation > approvals && signature > validation);
  assert.match(attest.steps[approvals].run, /actions\/runs\/\$GITHUB_RUN_ID\/approvals/u);
  assert.match(attest.steps[signature].with["subject-path"], /mcp-vm2-browser-only-off\.manifest\.json$/u);
  assert.equal(attest.steps[signature].with["create-storage-record"], false);
  for (const job of Object.values(lane.jobs)) for (const step of job.steps) {
    if (step.uses) assert.match(step.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/u);
    if (step.run) assert.doesNotMatch(step.run, /gh\s+release|systemctl|(?:\s|^)ssh\s|oci\s+compute|wrangler\s+deploy/u);
  }
});

test("signer verifies exact manifest shape and compressed bytes without extracting the archive", async t => {
  const { jobs } = await workflow();
  const step = jobs.attest.steps.find(step => step.id === "artifact_check");
  assert.ok(step?.run);
  const temp = await mkdtemp(join(tmpdir(), "vm2-off-lane-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const incoming = join(temp, "vm2-off-in");
  await mkdir(incoming);
  const archiveBytes = Buffer.from("test-only opaque archive bytes: must not be extracted or executed");
  const manifest = vm2OffManifest(sha, { size: archiveBytes.length, sha256: createHash("sha256").update(archiveBytes).digest("hex") });
  const meta = join(incoming, "mcp-vm2-browser-only-off.manifest.json");
  const archive = join(incoming, manifest.archiveName);
  const asFile = value => writeFile(meta, JSON.stringify(value) + "\n");
  await writeFile(archive, archiveBytes);
  await asFile(manifest);
  const check = () => spawnSync("bash", ["-c", step.run], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, RUNNER_TEMP: temp, GITHUB_SHA: sha },
  });
  assert.equal(check().status, 0);
  await asFile({ ...manifest, target: "primary" });
  assert.equal(check().status, 1);
  await asFile({ ...manifest, activation: "on" });
  assert.equal(check().status, 1);
  await asFile(manifest);
  await writeFile(archive, Buffer.alloc(archiveBytes.length, "x"));
  assert.equal(check().status, 1);
  const other = join(temp, "same-bytes-outside");
  await writeFile(other, archiveBytes);
  await rm(archive);
  await symlink(other, archive);
  assert.equal(check().status, 1);
});

test("no empty-id download can fall back to downloading every artifact", async () => {
  const { jobs } = await workflow();
  const attest = jobs.attest.steps;
  const artifactId = attest.findIndex(step => step.id === "artifact_id_check");
  const download = attest.findIndex(step => step.uses?.startsWith("actions/download-artifact@"));
  assert.ok(artifactId > 0 && download === artifactId + 1);
  assert.match(attest[artifactId].run, /ARTIFACT_ID.*\^\[1-9\]/u);
  assert.match(attest[download].with["artifact-ids"], /needs\.bundle\.outputs\.artifact_id/u);
  for (const alternative of ["name", "pattern", "repository", "run-id", "github-token"]) {
    assert.equal(attest[download].with[alternative], undefined);
  }
});

const config = {
  GITHUB_REPOSITORY: "iFael/mcp-access-stack", GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REF: "refs/heads/main", GITHUB_REF_TYPE: "branch", GITHUB_REF_PROTECTED: "true",
  GITHUB_EVENT_NAME: "push", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
  GITHUB_WORKFLOW_REF: "iFael/mcp-access-stack/.github/workflows/vm2-browser-only-off.yml@refs/heads/main",
  GITHUB_REPOSITORY_ID: "101", EXPECTED_REPOSITORY_ID: "101", EXPECTED_ENVIRONMENT_ID: "203",
  EXPECTED_BRANCH_POLICY_ID: "305", EXPECTED_REVIEWER_ID: "409", CI_RUN_ID: "501", GITHUB_RUN_ID: "502",
};
const envReply = {
  id: 203, name: "vm2-off-attestation",
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: 409 } }] }],
};
const branches = { total_count: 1, branch_policies: [{ id: 305, name: "main" }] };
const approvals = [{ state: "approved", user: { id: 409 }, environments: [{ id: 203, name: "vm2-off-attestation" }] }];
const validCi = {
  id: 501, workflow_id: 99, head_branch: "main", head_sha: sha, event: "push",
  status: "completed", conclusion: "success", repository: { id: 101 }, head_repository: { id: 101 },
};
const stub = String.raw`gh() {
  for endpoint; do :; done
  case "$endpoint" in
    repos/iFael/mcp-access-stack) printf '%s\n' '{"id":101,"full_name":"iFael/mcp-access-stack"}' ;;
    repos/iFael/mcp-access-stack/git/ref/heads/main) printf '%s\n' "$FAKE_MAIN" ;;
    repos/iFael/mcp-access-stack/environments/vm2-off-attestation) [ -n "$FAKE_ENV" ] && printf '%s\n' "$FAKE_ENV" ;;
    repos/iFael/mcp-access-stack/environments/vm2-off-attestation/deployment-branch-policies) printf '%s\n' "$FAKE_BRANCHES" ;;
    repos/iFael/mcp-access-stack/actions/workflows/ci.yml) printf '%s\n' '{"path":".github/workflows/ci.yml","state":"active","id":99}' ;;
    repos/iFael/mcp-access-stack/actions/runs/501) printf '%s\n' "$FAKE_CI" ;;
    repos/iFael/mcp-access-stack/actions/runs/502/approvals) printf '%s\n' "$FAKE_APPROVALS" ;;
    *) return 99 ;;
  esac
}
`;

function checkGate(step, replace = {}) {
  const json = JSON.stringify;
  // All GitHub API calls are intercepted with documented response fixtures.
  return spawnSync("bash", ["-c", stub + step.run], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, ...config,
      FAKE_ENV: json(envReply), FAKE_BRANCHES: json(branches), FAKE_CI: json(validCi), FAKE_APPROVALS: json(approvals),
      FAKE_MAIN: json({ ref: "refs/heads/main", object: { type: "commit", sha } }), ...replace },
  });
}

test("signing gates reject unconfigured or substituted environments and refs", async () => {
  const { jobs } = await workflow();
  assert.equal(jobs.authorize_attestation.steps[0].run, jobs.attest.steps[0].run);
  const step = jobs.authorize_attestation.steps[0];
  const pass = checkGate(step);
  assert.equal(pass.status, 0, pass.stderr);
  for (const change of [
    { FAKE_ENV: "" }, { EXPECTED_ENVIRONMENT_ID: "" }, { EXPECTED_ENVIRONMENT_ID: "204" },
    { FAKE_ENV: JSON.stringify({ ...envReply, protection_rules: [] }) },
    { EXPECTED_REVIEWER_ID: "410" }, { GITHUB_REPOSITORY_ID: "102" }, { GITHUB_WORKFLOW_SHA: "c".repeat(40) },
    { GITHUB_REF_PROTECTED: "false" }, { GITHUB_REF: "refs/heads/MAIN" }, { GITHUB_RUN_ATTEMPT: "2" },
    { FAKE_BRANCHES: JSON.stringify({ total_count: 1, branch_policies: [{ id: 305, name: "main", type: "tag" }] }) },
    { FAKE_BRANCHES: JSON.stringify({ total_count: 1, branch_policies: [{ id: 304, name: "main" }] }) },
  ]) assert.notEqual(checkGate(step, change).status, 0);
});

test("observing the right live environment is not enough without exact CI and reviewer approval", async () => {
  const { jobs } = await workflow();
  const step = jobs.attest.steps.find(item => item.id === "owner_approval");
  const pass = checkGate(step);
  assert.equal(pass.status, 0, pass.stderr);
  for (const change of [
    { FAKE_APPROVALS: "[]" },
    { FAKE_APPROVALS: JSON.stringify([{ ...approvals[0], state: "rejected" }]) },
    { FAKE_APPROVALS: JSON.stringify([{ ...approvals[0], user: { id: 999 } }]) },
    { FAKE_APPROVALS: JSON.stringify([{ ...approvals[0], environments: [{ id: 999, name: "vm2-off-attestation" }] }]) },
    { FAKE_CI: JSON.stringify({ ...validCi, head_sha: "c".repeat(40) }) },
    { FAKE_CI: JSON.stringify({ ...validCi, event: "pull_request" }) },
    { FAKE_CI: JSON.stringify({ ...validCi, conclusion: "failure" }) },
  ]) assert.notEqual(checkGate(step, change).status, 0);
});

test("optional CI binding keeps stock transport separate and follows the protected admission checks", async () => {
  const { jobs } = await workflow();
  const steps = jobs.attest.steps;
  const optional = "${{ vars.MCP_VM2_CI_BINDING_ENABLED == 'true' }}";
  const at = id => steps.findIndex(step => step.id === id);
  const arrange = ["owner_approval", "artifact_check", "binding_predicate", "signature",
    "binding_ci", "ci_binding_signature", "binding_bundle"];
  const pos = arrange.map(at);
  assert.ok(pos.every((i, k) => i >= 0 && (!k || i > pos[k - 1])));
  for (const id of ["binding_predicate", "binding_ci", "ci_binding_signature", "binding_bundle"]) {
    assert.equal(steps[at(id)].if, optional);
  }
  assert.equal(at("ci_binding_signature"), at("binding_ci") + 1);
  assert.match(steps[at("binding_ci")].run, /"\$path\/attempts\/\$CI_RUN_ATTEMPT" "\$path"/u);
  assert.match(steps[at("binding_ci")].run, /\.run_attempt\|tostring/u);
  const subject = steps[at("ci_binding_signature")].with;
  assert.equal(subject["predicate-type"], "urn:mcp-access-stack:vm2:ci-package-binding:v1");
  assert.equal(subject["subject-name"], "mcp-vm2-browser-only-off.manifest.json");
  assert.match(subject["subject-digest"], /^sha256:\$\{\{ steps\.binding_predicate\.outputs\.manifest_sha \}\}$/u);
  assert.equal(subject["create-storage-record"], false);
  assert.equal(subject["subject-path"], undefined);
  const artifact = steps[at("artifact_check")].run;
  assert.ok(artifact.indexOf(".equals(manifestBytes)") < artifact.indexOf('.update(manifestBytes)'));
  assert.match(steps[at("binding_predicate")].env.VERIFIED_ARCHIVE_SHA, /steps\.artifact_check\.outputs\.archive_sha/u);
  assert.match(steps[at("binding_bundle")].run, /sha256sum "\$manifest"/u);
  assert.match(steps[at("binding_bundle")].run, /sha256sum "\$archive"/u);
  const extra = steps.find(s => s.name === "Upload optional CI binding without changing the stock package");
  assert.equal(extra.if, optional);
  assert.match(extra.with.name, /github\.run_id.*github\.run_attempt/u);
  assert.match(extra.with.path, /steps\.binding_bundle\.outputs\.path/u);
  const stock = steps.find(s => s.with?.name?.startsWith("mcp-vm2-browser-only-off-signed-"));
  assert.match(stock.with.path, /\/vm2-off-in$/u);
  assert.ok(steps.indexOf(extra) < steps.indexOf(stock));
});

test("bundle builds the complete internal dependency graph before packaging", async () => {
  const { jobs } = await workflow();
  const step = jobs.bundle.steps.find(item => item.run?.includes("browser-only-vm2-off-artifact.mjs build"));
  assert.ok(step);
  const lines = step.run.split("\n").map(line => line.trim());
  const builds = lines.map(line => /^npm run build --workspace (\S+)$/u.exec(line)?.[1]).filter(Boolean);
  const manifests = await Promise.all([
    "packages/mcp-core", "packages/edge-protocol", "packages/update-control-contract",
    "services/workspace-agent", "services/mcp-gateway", "services/browser-worker",
  ].map(path => readFile(new URL(`../../${path}/package.json`, import.meta.url), "utf8").then(JSON.parse)));
  assert.deepEqual(new Set(builds), new Set(manifests.map(manifest => manifest.name)));
  assert.equal(builds.length, manifests.length, "no repeated internal build");
  for (const manifest of manifests) {
    const position = builds.indexOf(manifest.name);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (!/^@(?:vs-code-gpt|mcp-access-stack)\//u.test(dependency)) continue;
      const earlier = builds.indexOf(dependency);
      assert.ok(earlier >= 0 && earlier < position, `${dependency} must build before ${manifest.name}`);
    }
  }
  const packageAt = lines.findIndex(line => line.startsWith("node deploy/linux/browser-only-vm2-off-artifact.mjs build "));
  assert.ok(packageAt > lines.findLastIndex(line => /^npm run build --workspace /u.test(line)));
});
