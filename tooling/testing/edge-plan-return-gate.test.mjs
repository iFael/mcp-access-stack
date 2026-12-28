import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("the spent rollback check has no workflow, executable reader or dispatch gate", () => {
  const root = new URL("../../", import.meta.url);
  const workflows = new URL(".github/workflows/", root);
  for (const path of [
    ".github/workflows/update-control-rollback-read.yml",
    ".github/workflows/update-control-rollback-read.yaml",
    "tooling/update-control-return-read.mjs",
    "tooling/update-control-return-gate.mjs",
  ]) assert.equal(lstatSync(new URL(path, root), { throwIfNoEntry: false }), undefined, path);

  for (const name of readdirSync(workflows).filter(name => /\.ya?ml$/iu.test(name))) {
    const contents = readFileSync(new URL(name, workflows), "utf8");
    // Keep the planning path filter so a reintroduction triggers review.
    assert.doesNotMatch(contents, /update-control-return-(?:read|gate|provider)\.mjs/u, name);
  }
});
