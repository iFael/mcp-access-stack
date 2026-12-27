import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(repoRoot, relativePath), "utf8"));
}

async function collectFiles(root, predicate) {
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(fullPath, predicate));
    } else if (predicate(fullPath)) {
      files.push(fullPath);
    }
  }
  return files;
}

test("uses one canonical source-resolution contract for internal packages", async () => {
  const tsconfig = await readJson("tsconfig.json");
  assert.deepEqual(tsconfig.compilerOptions.paths, {
    "@vs-code-gpt/shared": ["./packages/mcp-core/src/index.ts"],
    "@vs-code-gpt/shared/browser-only-desktop-input": ["./packages/mcp-core/src/browser-only-desktop-input.ts"],
    "@vs-code-gpt/shared/browser-only-launch-contract": ["./packages/mcp-core/src/browser-only-launch-contract.ts"],
    "@vs-code-gpt/local-agent": ["./services/workspace-agent/src/index.ts"],
    "@mcp-access-stack/edge-protocol": ["./packages/edge-protocol/src/index.ts"],
    "@mcp-access-stack/edge-protocol/browser-provider-tools": ["./packages/edge-protocol/src/browser-provider-tools.ts"],
    "@mcp-access-stack/edge-protocol/companion-update-attempt": ["./packages/edge-protocol/src/companion-update-attempt.ts"],
    "@mcp-access-stack/edge-protocol/receipt-fence": ["./packages/edge-protocol/src/receipt-fence.ts"],
    "@mcp-access-stack/edge-protocol/receipt-origin": ["./packages/edge-protocol/src/receipt-origin.ts"],
    "@mcp-access-stack/edge-protocol/vm1-owner-transport": ["./packages/edge-protocol/src/vm1-owner-transport.ts"],
    "@mcp-access-stack/update-control-contract": ["./packages/update-control-contract/src/index.ts"],
    "@mcp-access-stack/mcp-owner-auth": ["./packages/mcp-owner-auth/src/index.ts"],
  });

  const preset = await readFile(path.join(repoRoot, "jest.preset.ts"), "utf8");
  assert.match(preset, /pathsToModuleNameMapper/u);
  assert.doesNotMatch(preset, /sharedSourceUrl/u);

  for (const relativePath of [
    "packages/mcp-core/jest.config.ts",
    "services/browser-worker/jest.config.ts",
    "services/mcp-edge-gateway/jest.config.ts",
    "services/mcp-gateway/jest.config.ts",
    "services/workspace-agent/jest.config.ts",
    "services/oracle-release-orchestrator/jest.config.ts",
    "services/update-control-worker/jest.config.ts",
  ]) {
    const config = await readFile(path.join(repoRoot, relativePath), "utf8");
    assert.doesNotMatch(config, /sharedSourceUrl/u, `${relativePath} must rely on the shared preset mapping`);
  }
});

test("removes edge-protocol source escape hatches and test prebuild coupling", async () => {
  const rootPackage = await readJson("package.json");
  const edgeProtocolPackage = await readJson("packages/edge-protocol/package.json");

  assert.equal(edgeProtocolPackage.exports["./source"], undefined);
  assert.deepEqual(edgeProtocolPackage.exports["./browser-provider-tools"], {
    types: "./dist/browser-provider-tools.d.ts",
    import: "./dist/browser-provider-tools.js",
  });
  assert.equal(rootPackage.scripts["pretest:mcp-gateway"], undefined);
  assert.match(rootPackage.scripts["test:typescript"], /test:mcp-edge-gateway/u);
  assert.match(rootPackage.scripts["ci:main:edge"], /test:mcp-edge-gateway/u);

  const edgeFiles = await collectFiles(
    path.join(repoRoot, "services", "mcp-edge-gateway"),
    (file) => /\.(?:ts|json)$/u.test(file),
  );
  for (const file of edgeFiles) {
    const content = await readFile(file, "utf8");
    assert.doesNotMatch(
      content,
      /@mcp-access-stack\/edge-protocol\/source/u,
      `${path.relative(repoRoot, file)} still uses the obsolete /source subpath`,
    );
  }
});

test("root tests build the Update Control contract before the workspace agent", async () => {
  const { scripts } = await readJson("package.json");
  const contract = scripts.test.indexOf("tsc -p packages/update-control-contract/tsconfig.json");
  const agent = scripts.test.indexOf("tsc -p services/workspace-agent/tsconfig.json");
  assert.ok(contract >= 0 && contract < agent, "npm test must work without an existing contract dist");
});

test("Oracle artifact builds materialize the compile-time shared types on clean main", async () => {
  const { scripts } = await readJson("package.json");
  assert.equal(scripts["prebuild:update-control-oracle-runtime"], "npm run build --workspace @vs-code-gpt/shared");
  assert.equal(scripts["build:update-control-oracle-runtime"], "node tooling/update-control-oracle-runtime.mjs build");
});

test("builds edge-protocol before compiling the main gateway shard", async () => {
  const rootPackage = await readJson("package.json");
  const script = rootPackage.scripts["ci:main:gateway"];
  const edgeBuild = "npm run build --workspace @mcp-access-stack/edge-protocol";
  const gatewayBuild = "npm run build --workspace @vs-code-gpt/remote-mcp-gateway";

  assert.equal(typeof script, "string");
  const edgeBuildIndex = script.indexOf(edgeBuild);
  const gatewayBuildIndex = script.indexOf(gatewayBuild);
  assert.notEqual(edgeBuildIndex, -1, "main gateway shard must materialize edge-protocol on a clean checkout");
  assert.notEqual(gatewayBuildIndex, -1, "main gateway shard must compile the gateway workspace");
  assert.ok(edgeBuildIndex < gatewayBuildIndex, "edge-protocol must be built before the gateway workspace");
});

test("keeps edge gateway tests in the official Jest and CI surfaces", async () => {
  const rootPackage = await readJson("package.json");
  const edgePackage = await readJson("services/mcp-edge-gateway/package.json");
  const rootJest = await readFile(path.join(repoRoot, "jest.config.ts"), "utf8");

  assert.equal(typeof edgePackage.scripts.test, "string");
  assert.equal(typeof rootPackage.scripts["test:mcp-edge-gateway"], "string");
  assert.match(rootJest, /services\/mcp-edge-gateway\/jest\.config\.ts/u);
});

test("uses one worktree-safe Jest runner instead of hardcoded node_modules paths", async () => {
  const packageFiles = [
    "package.json",
    "packages/mcp-core/package.json",
    "services/browser-worker/package.json",
    "services/mcp-edge-gateway/package.json",
    "services/mcp-gateway/package.json",
    "services/workspace-agent/package.json",
    "services/oracle-release-orchestrator/package.json",
    "packages/update-control-contract/package.json",
    "packages/mcp-owner-auth/package.json",
    "services/update-control-worker/package.json",
  ];

  for (const relativePath of packageFiles) {
    const packageJson = await readJson(relativePath);
    for (const [name, command] of Object.entries(packageJson.scripts ?? {})) {
      assert.doesNotMatch(
        command,
        /node_modules\/jest\/bin\/jest\.js/u,
        `${relativePath}#${name} must use the shared Jest runner`,
      );
    }
  }

  const runner = await readFile(path.join(repoRoot, "tooling/testing/run-jest.mjs"), "utf8");
  assert.match(runner, /createRequire/u);
  assert.match(runner, /jest\/package\.json/u);
  assert.match(runner, /"bin", "jest\.js"/u);
});

test("builds edge-protocol before invoking Wrangler without nested custom builds", async () => {
  const wrangler = await readJson("services/mcp-edge-gateway/wrangler.jsonc");
  const edgePackage = await readJson("services/mcp-edge-gateway/package.json");
  const edgeBuild = "npm run build --workspace @mcp-access-stack/edge-protocol";

  assert.equal(wrangler.build, undefined, "Wrangler must not launch nested npm builds");
  for (const scriptName of ["check", "deploy", "dev"]) {
    const script = edgePackage.scripts[scriptName];
    assert.equal(typeof script, "string");
    const edgeBuildIndex = script.indexOf(edgeBuild);
    const wranglerIndex = script.indexOf("wrangler");
    assert.notEqual(edgeBuildIndex, -1, `${scriptName} must build edge-protocol explicitly`);
    assert.notEqual(wranglerIndex, -1, `${scriptName} must invoke Wrangler`);
    assert.ok(edgeBuildIndex < wranglerIndex, `${scriptName} must build edge-protocol before Wrangler`);
    assert.match(script, /--cwd \.\.\/\.\./u);
    assert.match(script, /--config services\/mcp-edge-gateway\/wrangler\.jsonc/u);
  }
});

test("Edge compiles and bundles the portable desktop contract without importing the Node-only shared barrel", async () => {
  const edge = await readJson("services/mcp-edge-gateway/package.json");
  const shared = await readJson("packages/mcp-core/package.json");
  const lock = await readJson("package-lock.json");
  const modulePath = "@vs-code-gpt/shared/browser-only-desktop-input";
  const build = "npm run build --workspace @vs-code-gpt/shared";
  assert.equal(edge.dependencies["@vs-code-gpt/shared"], shared.version);
  assert.equal(lock.packages["services/mcp-edge-gateway"].dependencies["@vs-code-gpt/shared"], shared.version);
  assert.deepEqual(shared.exports["./browser-only-desktop-input"], {
    types: "./dist/browser-only-desktop-input.d.ts",
    import: "./dist/browser-only-desktop-input.js",
  });
  assert.deepEqual((await readJson("tsconfig.json")).compilerOptions.paths[modulePath], ["./packages/mcp-core/src/browser-only-desktop-input.ts"]);
  const route = await readFile(path.join(repoRoot, "services/mcp-edge-gateway/src/control-plane/browser-only-desktop-route.ts"), "utf8");
  assert.ok(route.includes('from "' + modulePath + '"'));
  for (const name of ["check", "deploy", "dev"]) {
    assert.ok(edge.scripts[name].includes(build) && edge.scripts[name].indexOf(build) < edge.scripts[name].indexOf("wrangler"), name);
  }
  for (const [file, step] of [
    [".github/workflows/ci.yml", "Prepare clean Linux dependency graph, no credentials"],
    [".github/workflows/edge-beta84-bridge-stage.yml", "Build Edge bundle dependencies"],
    [".github/workflows/edge-cas-candidate-stage.yml", "Build Edge package dependencies"],
  ]) {
    const workflow = await readFile(path.join(repoRoot, file), "utf8");
    const body = workflow.split("- name: " + step)[1]?.split(/\n      - name:/u)[0];
    assert.ok(body?.includes(build), file);
  }
});
