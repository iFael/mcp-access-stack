import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyChangedPaths, resolveChangedPaths } from "./resolve-impact.mjs";

function pick(result) {
  return {
    shared: result.shared,
    edgeProtocol: result.edgeProtocol,
    workspaceAgent: result.workspaceAgent,
    mcpGateway: result.mcpGateway,
    edgeGateway: result.edgeGateway,
    browserWorker: result.browserWorker,
    windowsRuntime: result.windowsRuntime,
    linuxRuntime: result.linuxRuntime,
    operationsTooling: result.operationsTooling,
    updateControl: result.updateControl,
    rootBroad: result.rootBroad,
    docsOnly: result.docsOnly,
  };
}

test("docs-only changes do not fan out into runtime validation", () => {
  const result = classifyChangedPaths([
    "README.md",
    "docs/architecture/EDGE_MCP_RUNTIME.md",
  ]);
  assert.deepEqual(pick(result), {
    shared: false,
    edgeProtocol: false,
    workspaceAgent: false,
    mcpGateway: false,
    edgeGateway: false,
    browserWorker: false,
    windowsRuntime: false,
    linuxRuntime: false,
    operationsTooling: false,
    updateControl: false,
    rootBroad: false,
    docsOnly: true,
  });
});

test("shared mcp-core changes fan out to known consumers", () => {
  const result = classifyChangedPaths(["packages/mcp-core/src/contracts.ts"]);
  assert.equal(result.shared, true);
  assert.equal(result.workspaceAgent, true);
  assert.equal(result.mcpGateway, true);
  assert.equal(result.browserWorker, true);
  assert.equal(result.windowsRuntime, true);
  assert.equal(result.linuxRuntime, true);
  assert.equal(result.edgeGateway, true);
  assert.equal(result.rootBroad, false);
  assert.equal(result.docsOnly, false);
});

test("mcp-gateway changes include the Edge parity consumer", () => {
  const result = classifyChangedPaths([
    "services/mcp-gateway/src/mcp/server.ts",
  ]);
  assert.equal(result.mcpGateway, true);
  assert.equal(result.edgeGateway, true);
  assert.equal(result.windowsRuntime, true);
  assert.equal(result.linuxRuntime, true);
});

test("VM1 authority fence sources run the Linux lane that proves them", () => {
  for (const filePath of [
    "tooling/sealed_pid1.py",
    "tooling/sealed_admin_ci.py",
    "tooling/preparer-worker.mjs",
    "tooling/disposable-sealed-maintenance.py",
    "tooling/maintenance_with_sealed_slot.py",
    "tooling/qualification-stager.mjs",
    "tooling/qualified-runtime-files.mjs",
    "tooling/vm1-stage-ci-run-stage-proof.sh",
    "tooling/vm1_legacy_drain.py",
  ]) {
    assert.equal(classifyChangedPaths([filePath]).linuxRuntime, true, filePath);
  }
});

test("personal Chrome smoke changes run the gateway lanes that execute it", () => {
  const result = classifyChangedPaths(["tooling/smoke/browser/personal-frame-sequence-smoke.ts"]);
  assert.equal(result.mcpGateway, true);
  assert.equal(result.operationsTooling, true);
  assert.equal(result.browserWorker, false);
  assert.equal(result.rootBroad, false);
});

test("edge protocol changes fan out to both gateway consumers", () => {
  const result = classifyChangedPaths(["packages/edge-protocol/src/index.ts"]);
  assert.equal(result.edgeProtocol, true);
  assert.equal(result.mcpGateway, true);
  assert.equal(result.edgeGateway, true);
  assert.equal(result.windowsRuntime, true);
  assert.equal(result.linuxRuntime, true);
  assert.equal(result.browserWorker, false);
});

test("workspace-agent changes include the gateway that embeds it", () => {
  const result = classifyChangedPaths(["services/workspace-agent/src/local-agent.ts"]);
  assert.equal(result.workspaceAgent, true);
  assert.equal(result.mcpGateway, true);
  assert.equal(result.windowsRuntime, true);
  assert.equal(result.linuxRuntime, true);
  assert.equal(result.browserWorker, false);
});

test("Linux runtime changes stay targeted to the Linux assurance lane", () => {
  const result = classifyChangedPaths(["deploy/linux/Start-McpEdgeConnector.sh"]);
  assert.equal(result.linuxRuntime, true);
  assert.equal(result.windowsRuntime, false);
  assert.equal(result.operationsTooling, true);
  assert.equal(result.rootBroad, false);
});

test("resolver execution failures stay fail-closed to broad coverage", () => {
  const stdout = execFileSync(
    process.execPath,
    [fileURLToPath(new URL("./resolve-impact.mjs", import.meta.url))],
    { encoding: "utf8" },
  );
  const result = JSON.parse(stdout);

  assert.equal(result.resolverFailed, true);
  assert.equal(result.rootBroad, true);
  for (const key of [
    "shared",
    "edgeProtocol",
    "workspaceAgent",
    "mcpGateway",
    "edgeGateway",
    "browserWorker",
    "windowsRuntime",
    "linuxRuntime",
    "operationsTooling",
    "updateControl",
  ]) {
    assert.equal(result[key], true, `${key} should remain true on resolver failure`);
  }
  assert.equal(result.docsOnly, false);
});

test("root dependency graph changes fail closed to broad coverage", () => {
  const result = classifyChangedPaths(["package-lock.json"]);
  for (const [key, value] of Object.entries(result)) {
    if (key === "docsOnly" || key === "resolverFailed" || key === "changedPaths") continue;
    assert.equal(value, true, `${key} should be true for root broad changes`);
  }
  assert.equal(result.docsOnly, false);
});

test("unknown relevant source paths fail closed to broad coverage", () => {
  const result = classifyChangedPaths(["experimental/new-runtime-hook.mjs"]);
  assert.equal(result.rootBroad, true);
  assert.equal(result.shared, true);
  assert.equal(result.edgeProtocol, true);
  assert.equal(result.workspaceAgent, true);
  assert.equal(result.mcpGateway, true);
  assert.equal(result.edgeGateway, true);
  assert.equal(result.browserWorker, true);
  assert.equal(result.windowsRuntime, true);
  assert.equal(result.linuxRuntime, true);
  assert.equal(result.operationsTooling, true);
});

test("Update Control changes run the independent API, contract and auth lanes only", () => {
  const worker = classifyChangedPaths(["services/update-control-worker/src/worker.ts"]);
  assert.equal(worker.updateControl, true);
  assert.equal(worker.edgeGateway, false);
  assert.equal(worker.windowsRuntime, false);
  assert.equal(worker.rootBroad, false);

  const sharedAuth = classifyChangedPaths(["packages/mcp-owner-auth/src/owner-oauth.ts"]);
  assert.equal(sharedAuth.updateControl, true);
  assert.equal(sharedAuth.edgeGateway, true);
  assert.equal(sharedAuth.rootBroad, false);

  const ledgerApi = classifyChangedPaths(["services/oracle-release-orchestrator/src/read-api.ts"]);
  assert.equal(ledgerApi.updateControl, true);
  assert.equal(ledgerApi.rootBroad, false);
});

test("Oracle receipt migration and rehearsal tooling activate the canonical orchestrator tests", () => {
  for (const path of [
    "tooling/oracle-git-receipt-rehearsal.mjs",
    "tooling/oracle-git-receipt-rehearsal.test.mjs",
    "tooling/oracle-update-migration-export.mjs",
    "tooling/oracle-update-migration-export.test.mjs",
    "tooling/oracle-update-migration-staging.mjs",
    "tooling/oracle-update-migration-staging.test.mjs",
    "tooling/oracle-release-orchestrator-entrypoints.test.mjs",
  ]) {
    const result = classifyChangedPaths([path]);
    assert.equal(result.updateControl, true, path);
    assert.equal(result.operationsTooling, true, path);
    assert.equal(result.rootBroad, false, path);
  }
  assert.equal(classifyChangedPaths(["tooling/release/download-gitleaks.test.mjs"]).updateControl, false);
});

test("Edge Gateway-only changes stay on the edge-specific lane", () => {
  const edge = classifyChangedPaths(["services/mcp-edge-gateway/src/worker.ts"]);
  assert.equal(edge.edgeGateway, true);
  assert.equal(edge.updateControl, false);
  assert.equal(edge.rootBroad, false);
  assert.equal(edge.shared, false);
  assert.equal(edge.edgeProtocol, false);
  assert.equal(edge.mcpGateway, false);
  assert.equal(edge.workspaceAgent, false);
  assert.equal(edge.browserWorker, false);
});

function withGitFixture(action) {
  const cwd = mkdtempSync(join(tmpdir(), "mcp-impact-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    git("config", "user.name", "MCP Test");
    git("config", "user.email", "mcp-test@example.invalid");
    git("config", "core.autocrlf", "false");
    mkdirSync(join(cwd, "packages", "mcp-core"), { recursive: true });
    mkdirSync(join(cwd, "docs"));
    writeFileSync(join(cwd, "packages", "mcp-core", "contract.ts"), "export const contract = 1;\n");
    writeFileSync(join(cwd, "package-lock.json"), "{}\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    action({ cwd, git, base });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
test("deletions remain in the impact set", () => withGitFixture(({cwd, git, base}) => {
  rmSync(join(cwd, "packages", "mcp-core", "contract.ts"));
  writeFileSync(join(cwd, "docs", "note.md"), "note");
  git("add", "-A"); git("commit", "-qm", "delete and docs");
  const paths = resolveChangedPaths(base, git("rev-parse", "HEAD"), cwd);
  assert.ok(paths.includes("packages/mcp-core/contract.ts"));
  assert.equal(classifyChangedPaths(paths).shared, true);
}));
test("cross-surface renames include both old and new paths", () => withGitFixture(({cwd, git, base}) => {
  renameSync(join(cwd, "packages", "mcp-core", "contract.ts"), join(cwd, "docs", "contract.md"));
  git("add", "-A"); git("commit", "-qm", "rename");
  const paths = resolveChangedPaths(base, git("rev-parse", "HEAD"), cwd);
  assert.deepEqual(new Set(paths), new Set(["packages/mcp-core/contract.ts", "docs/contract.md"]));
  assert.equal(classifyChangedPaths(paths).shared, true);
}));
test("deleted root lock file broadens coverage", () => withGitFixture(({cwd, git, base}) => {
  rmSync(join(cwd, "package-lock.json"));
  git("add", "-A"); git("commit", "-qm", "delete lock");
  assert.equal(classifyChangedPaths(resolveChangedPaths(base, git("rev-parse", "HEAD"), cwd)).rootBroad, true);
}));
test("resolves NUL-delimited ordinary space and Unicode names literally", () => withGitFixture(({cwd, git, base}) => {
  writeFileSync(join(cwd, "docs", "caf\u00e9 note.md"), "note");
  git("add", "-A"); git("commit", "-qm", "unicode path");
  assert.deepEqual(resolveChangedPaths(base, git("rev-parse", "HEAD"), cwd), ["docs/caf\u00e9 note.md"]);
}));
test("malformed ref cannot reach Git", () => {
  for (const ref of ["HEAD", "--output=/tmp/unwanted", "a".repeat(39), "a".repeat(41)]) {
    assert.throws(() => resolveChangedPaths(ref, "b".repeat(40)), /full lowercase commit SHAs/u);
  }
});
test("ambiguous name fails closed to broad coverage", { skip: process.platform === "win32" }, () => withGitFixture(({cwd, git, base}) => {
  writeFileSync(join(cwd, "docs", "ambiguous\npath.md"), "note");
  git("add", "-A"); git("commit", "-qm", "ambiguous path");
  const result = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("./resolve-impact.mjs", import.meta.url)), "--base", base, "--head", git("rev-parse", "HEAD")], {cwd, encoding:"utf8"}));
  assert.equal(result.resolverFailed, true);
  assert.equal(result.rootBroad, true);
}));
