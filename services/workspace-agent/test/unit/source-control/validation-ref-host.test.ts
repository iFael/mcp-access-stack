import assert from "node:assert/strict";
import { it } from "@jest/globals";
import { bindValidationEnrollment, loadValidationRefHost, validationInstallation } from "../../../src/source-control/validation-ref-host.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const revision = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const entry = () => ({
  purpose: "create-only-validation-ref", enrollmentId: id, repository: "iFael/mcp-access-stack",
  enrollmentRevision: revision, repositoryId: 42, installationId: 25, appId: 16, expiresAt: Date.now() + 60_000,
  contents: "write", workflows: "write", token: "ghs_synthetic_not_a_real_token",
});

it("keeps the channel disabled until enrolled, including during handover", async () => {
  assert.equal(await loadValidationRefHost({}, "/unused"), undefined);
  assert.equal(await loadValidationRefHost({ MCP_VALIDATION_REF_ENROLLMENT_ID: id, MCP_CONNECTOR_HANDOVER: "1" }, "/unused"), undefined);
  await assert.rejects(loadValidationRefHost({ MCP_VALIDATION_REF_ENROLLMENT_ID: "invalid" }, "/unused"),
    { code: "CAPABILITY_UNSUPPORTED" });
});

it("reads an existing installation record for the exact enrollment", async () => {
  const value = entry();
  const source = validationInstallation(async key => { assert.equal(key, id); return value; }, id, 42, 25, 16, revision);
  const credential = await source.getCredential({});
  assert.equal(credential.source, "github-app-installation");
  assert.deepEqual(credential.issuance, {
    repositoryId: 42, expiresAt: value.expiresAt, permissions: { contents: "write", workflows: "write" },
  });
  value.workflows = "read";
  await assert.rejects(source.getCredential({}), { code: "CAPABILITY_UNSUPPORTED" });
});

for (const mismatch of [
  { repositoryId: 41 }, { installationId: 24 }, { appId: 17 }, { enrollmentId: "wrong" },
  { purpose: "release" }, { purpose: "create-only-commit-branch" }, { purpose: "recovery-preserve" },
  { actions: "write" }, { permissions: { actions:"write" } }, { enrollmentRevision: id }, { expiresAt: 1 }, { contents: "read" }, { token: "gho_synthetic_not_a_real_token" },
]) {
  it("rejects an issuance mismatch on " + Object.keys(mismatch)[0] + (mismatch.purpose ?? ""), async () => {
    const source = validationInstallation(async () => ({ ...entry(), ...mismatch }), id, 42, 25, 16, revision);
    await assert.rejects(source.getCredential({}), { code: "CAPABILITY_UNSUPPORTED" });
  });
}

it("revokes a live binding when its protected enrollment disappears, changes or expires", async () => {
  const original = { ...entry(), ownerId: "usr_" + id, revision, state: "active" };
  let current: unknown = original;
  const bound = await bindValidationEnrollment(async () => current, id);
  await bound.assertCurrent();
  for (const changed of [
    undefined, { ...original, state: "revoked" }, { ...original, expiresAt: 1 },
    { ...original, revision: id }, { ...original, installationId: 99 }, { ...original, ownerId: "usr_" + revision },
  ]) {
    current = changed;
    await assert.rejects(bound.assertCurrent, { code: "CAPABILITY_UNSUPPORTED" });
  }
});
