import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { validateServiceBoundaries } from "./validate-repository-structure.mjs";

test("rejects production imports that reach another service internal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-structure-boundary-"));
  try {
    await mkdir(path.join(root, "services", "alpha", "src"), { recursive: true });
    await mkdir(path.join(root, "services", "beta", "src"), { recursive: true });
    await writeFile(
      path.join(root, "services", "alpha", "src", "index.ts"),
      'import { internal } from "../../beta/src/internal.js";\nvoid internal;\n',
      "utf8",
    );
    await writeFile(
      path.join(root, "services", "beta", "src", "internal.ts"),
      "export const internal = true;\n",
      "utf8",
    );

    const issues = [];
    validateServiceBoundaries(root, issues);

    assert.deepEqual(issues, [
      "services/alpha/src/index.ts imports another service internal: ../../beta/src/internal.js",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("allows relative imports that stay inside the current service", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-structure-local-"));
  try {
    await mkdir(path.join(root, "services", "alpha", "src"), { recursive: true });
    await writeFile(
      path.join(root, "services", "alpha", "src", "index.ts"),
      'import { local } from "./local.js";\nvoid local;\n',
      "utf8",
    );
    await writeFile(
      path.join(root, "services", "alpha", "src", "local.ts"),
      "export const local = true;\n",
      "utf8",
    );

    const issues = [];
    validateServiceBoundaries(root, issues);

    assert.deepEqual(issues, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isolates TypeScript test workspaces and serializes Browser Worker", async () => {
  const rootPackage = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const browserPackage = JSON.parse(
    await readFile(
      new URL("../../services/browser-worker/package.json", import.meta.url),
      "utf8",
    ),
  );

  assert.equal(
    rootPackage.scripts["test:typescript"],
    "npm run test:browser-worker && npm run test:mcp-core && npm run test:mcp-gateway && npm run test:workspace-agent && npm run test:mcp-edge-gateway && npm run test:oracle-release-orchestrator && npm run test:update-control-worker",
  );
  assert.match(browserPackage.scripts.test, /(?:^|\s)--runInBand(?:\s|$)/u);
  assert.doesNotMatch(
    rootPackage.scripts["test:typescript"],
    /node_modules\/jest\/bin\/jest\.js/u,
  );
});

test("keeps authoritative development and build surfaces on Node 26", async () => {
  const rootPackage = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  assert.equal(rootPackage.engines.node, ">=26");
  assert.match(rootPackage.devDependencies["@types/node"], /^\^26\./u);

  for (const workflowPath of [
    "../../.github/workflows/ci.yml",
    "../../.github/workflows/release.yml",
  ]) {
    const workflow = await readFile(new URL(workflowPath, import.meta.url), "utf8");
    const majors = [...workflow.matchAll(/node-version:\s*["']?(\d+)/gu)].map((match) => match[1]);
    assert.ok(majors.length > 0, `${workflowPath} must configure Node.js`);
    assert.deepEqual([...new Set(majors)], ["26"]);
  }

});

test("keeps edge-gateway-only PRs on the edge-specific typecheck", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const expected = `      - name: Typecheck affected graph
        if: >-
          github.event_name == 'pull_request' &&
          (needs.impact.outputs.shared == 'true' ||
           needs.impact.outputs.edgeProtocol == 'true' ||
           needs.impact.outputs.workspaceAgent == 'true' ||
           needs.impact.outputs.mcpGateway == 'true' ||
           needs.impact.outputs.browserWorker == 'true' ||
           needs.impact.outputs.rootBroad == 'true')
        env:
          MCP_TYPECHECK_JOBS: "2"
        run: npm run typecheck`;
  assert.ok(
    workflow.replaceAll("\r\n", "\n").includes(expected),
    "global typecheck must skip edge-gateway-only changes so Check Edge Gateway owns that scope",
  );
});

test("segmented typecheck defaults to serial, bounds opted-in parallelism and fails closed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-typecheck-scheduler-"));
  const script = new URL("../typescript/run-segmented-typecheck.mjs", import.meta.url);
  const names = ["mcp-core", "edge-protocol", "browser-worker", "workspace-agent",
    "oracle-release-orchestrator", "update-control", "mcp-gateway", "tooling"];
  try {
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({include: names}));
    for (const name of names) {
      await writeFile(path.join(root, `tsconfig.typecheck.${name}.json`),
        JSON.stringify({extends: "./tsconfig.json", include: [name]}));
    }
    const compiler = path.join(root, "node_modules", "typescript", "bin");
    await mkdir(compiler, {recursive: true});
    await writeFile(path.join(compiler, "tsc"), `
      const fs = require("node:fs");
      const name = process.argv.at(-1);
      fs.appendFileSync("events.jsonl", JSON.stringify({kind:"start",name})+"\\n");
      setTimeout(() => {
        fs.appendFileSync("events.jsonl", JSON.stringify({kind:"finish",name})+"\\n");
        if (process.env.FAIL_SEGMENT === name) process.exitCode = 1;
      }, 100);
    `);
    async function run(jobs, failSegment) {
      const eventsPath = path.join(root, "events.jsonl");
      await writeFile(eventsPath, "");
      const env = {...process.env};
      delete env.MCP_TYPECHECK_JOBS;
      delete env.FAIL_SEGMENT;
      if (jobs !== undefined) env.MCP_TYPECHECK_JOBS = jobs;
      if (failSegment !== undefined) env.FAIL_SEGMENT = failSegment;
      const result = spawnSync(process.execPath, [fileURLToPath(script)], {
        cwd: root, encoding: "utf8", env, timeout: 15000, windowsHide: true,
      });
      const raw = await readFile(eventsPath, "utf8");
      const events = raw.trim() ? raw.trim().split("\n").map(JSON.parse) : [];
      let active = 0;
      let peak = 0;
      for (const event of events) {
        active += event.kind === "start" ? 1 : -1;
        peak = Math.max(peak, active);
      }
      assert.equal(active, 0, "all started compilers must finish");
      return {result, events, peak};
    }
    const serial = await run(undefined);
    assert.equal(serial.result.status, 0, serial.result.stderr);
    assert.equal(serial.peak, 1);
    assert.equal(serial.events.length, names.length * 2);
    const parallel = await run("2");
    assert.equal(parallel.result.status, 0, parallel.result.stderr);
    assert.ok(parallel.peak <= 2);
    const firstBatchLog = parallel.result.stdout.split(/\r?\n/u).filter(line => line.startsWith("[typecheck]")).slice(0, 2);
    assert.deepEqual(firstBatchLog, ["[typecheck] mcp-core", "[typecheck] edge-protocol"],
      "both compilers are launched before waiting for a result");
    assert.deepEqual(parallel.events.filter(e => e.kind === "start").map(e => e.name).sort(),
      names.map(name => `tsconfig.typecheck.${name}.json`).sort());
    const failed = await run("2", "tsconfig.typecheck.mcp-core.json");
    assert.notEqual(failed.result.status, 0);
    assert.equal(failed.events.length, 4, "only the failed batch may start");
    assert.doesNotMatch(failed.result.stdout, /all segments passed/u);
    const invalid = await run("3");
    assert.notEqual(invalid.result.status, 0);
    assert.equal(invalid.events.length, 0);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test("fails closed without fan-out when the impact control plane is unavailable", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const normalized = workflow.replaceAll("\r\n", "\n");
  const impactBlock = normalized.slice(
    normalized.indexOf("  impact:\n"),
    normalized.indexOf("\n  pr-validation:\n"),
  );
  const checkBlock = normalized.slice(
    normalized.indexOf("  check:\n"),
    normalized.indexOf("\n  main-integration:\n"),
  );

  assert.doesNotMatch(normalized, /needs\.impact\.result != 'success'/u);
  assert.match(impactBlock, /runs-on: ubuntu-slim/u);
  assert.match(checkBlock, /runs-on: ubuntu-slim/u);
  assert.match(checkBlock, /test "\$IMPACT_RESULT" = "success"/u);
  assert.match(
    normalized,
    /github\.event_name == 'pull_request' &&\n\s+needs\.impact\.result == 'success' &&\n\s+needs\.impact\.outputs\.browserWorker == 'true'/u,
  );
  assert.match(
    normalized,
    /github\.event_name == 'pull_request' &&\n\s+needs\.impact\.result == 'success' &&\n\s+needs\.impact\.outputs\.workspaceAgent == 'true'/u,
  );
  assert.match(
    normalized,
    /github\.event_name == 'push' && needs\.impact\.result == 'success'/u,
  );
  assert.match(
    normalized,
    /always\(\) &&\n\s+needs\.impact\.result == 'success' &&\n\s+needs\.impact\.outputs\.docsOnly != 'true'/u,
  );
});

test("routes Update Control changes through dedicated typechecks", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const checkStart = workflow.indexOf("      - name: Check independent Update Control Worker");
  const operationsStart = workflow.indexOf("      - name: Validate operations", checkStart);
  const updateControlCheck = workflow.slice(checkStart, operationsStart);
  assert.ok(checkStart >= 0 && operationsStart > checkStart, "dedicated Update Control check must exist");
  assert.ok(
    updateControlCheck.includes("needs.impact.outputs.updateControl == 'true'"),
    "Update Control changes must run their dedicated validation",
  );
  assert.ok(
    updateControlCheck.includes("npm run check:update-control && npm run test:update-control-worker"),
    "Update Control lane must typecheck and test its Worker",
  );
});

test("keeps main integration sharded instead of one monolithic timeout", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const normalized = workflow.replaceAll("\r\n", "\n");
  assert.doesNotMatch(
    normalized,
    /^\s*run: npm run ci:main\s*$/mu,
    "main push must not serialize the full integration graph behind one timeout",
  );
  const expectedMatrix = `    strategy:
      fail-fast: false
      matrix:
        target:
          - core
          - node
          - workspace-agent
          - gateway
          - edge`;
  assert.ok(
    normalized.includes(expectedMatrix),
    "main integration must keep independent core, node, workspace-agent, gateway and edge shards",
  );
  assert.match(
    normalized,
    /run: npm run ci:main:\$\{\{ matrix\.target \}\}/u,
    "each main integration shard must execute its dedicated package script",
  );
});

test("provisions Playwright Chromium for the main node shard", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const normalized = workflow.replaceAll("\r\n", "\n");
  const mainIntegrationStart = normalized.indexOf("  main-integration:");
  const mainBrowserStart = normalized.indexOf("\n  main-browser:", mainIntegrationStart);
  assert.ok(
    mainIntegrationStart >= 0 && mainBrowserStart > mainIntegrationStart,
    "main integration job must be present before the browser job",
  );
  const mainIntegration = normalized.slice(mainIntegrationStart, mainBrowserStart);
  assert.match(
    mainIntegration,
    /- name: Install Playwright Chromium for node shard\s+if: matrix\.target == 'node'\s+run: npx playwright install chromium/u,
    "main-node runs Playwright-backed fixture tests and must provision Chromium",
  );
});

test("uses the bounded registry retry for Windows CI installs", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const windowsJobs = workflow.replaceAll("\r\n", "\n")
    .split(/\n(?= {2}[\w-]+:\n)/u)
    .filter((job) => /^    runs-on: windows-latest$/mu.test(job));

  assert.ok(windowsJobs.length > 0, "CI must have Windows jobs");
  for (const job of windowsJobs) {
    const name = job.split("\n", 1)[0].trim();
    assert.match(
      job,
      /- name: Install dependencies(?:\n {8}if:[^\n]+)?\n {8}shell: bash\n {8}run: bash tooling\/ci\/install-windows-dependencies\.sh/u,
      name,
    );
  }
});

test("parallelizes expensive PR validation lanes behind the canonical check", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const normalized = workflow.replaceAll("\r\n", "\n");
  const validationStart = normalized.indexOf("  pr-validation:");
  const browserStart = normalized.indexOf("\n  pr-browser-worker:", validationStart);
  const personalSmokeStart = normalized.indexOf("\n  pr-personal-chrome-smoke:", browserStart);
  const workspaceUnitStart = normalized.indexOf("\n  pr-workspace-agent-unit:", personalSmokeStart);
  const workspaceIntegrationShard1Start = normalized.indexOf("\n  pr-workspace-agent-integration-shard-1:", workspaceUnitStart);
  const workspaceIntegrationShard2Start = normalized.indexOf("\n  pr-workspace-agent-integration-shard-2:", workspaceIntegrationShard1Start);
  const workspaceAggregateStart = normalized.indexOf("\n  pr-workspace-agent:", workspaceIntegrationShard2Start);
  const windowsDistributionStart = normalized.indexOf("\n  pr-windows-distribution:", workspaceAggregateStart);
  const runtimeCoreStart = normalized.indexOf("\n  pr-runtime-assurance-core:", windowsDistributionStart);
  const runtimeAggregateStart = normalized.indexOf("\n  pr-runtime-assurance:", runtimeCoreStart);
  const checkStart = normalized.indexOf("\n  check:", runtimeAggregateStart);
  const mainStart = normalized.indexOf("\n  main-integration:", checkStart);

  assert.ok(
    validationStart >= 0 &&
      browserStart > validationStart &&
      personalSmokeStart > browserStart &&
      workspaceUnitStart > personalSmokeStart &&
      workspaceIntegrationShard1Start > workspaceUnitStart &&
      workspaceIntegrationShard2Start > workspaceIntegrationShard1Start &&
      workspaceAggregateStart > workspaceIntegrationShard2Start &&
      windowsDistributionStart > workspaceAggregateStart &&
      runtimeCoreStart > windowsDistributionStart &&
      runtimeAggregateStart > runtimeCoreStart &&
      checkStart > runtimeAggregateStart &&
      mainStart > checkStart,
    "PR validation lanes must run before the canonical check aggregator and main integration",
  );

  const validation = normalized.slice(validationStart, browserStart);
  assert.doesNotMatch(validation, /- name: Install Playwright Chromium/u);
  assert.doesNotMatch(validation, /- name: Test Browser Worker/u);
  assert.doesNotMatch(validation, /- name: Build Browser Worker/u);
  assert.doesNotMatch(validation, /- name: Test Workspace Agent/u);
  assert.doesNotMatch(validation, /- name: Validate Windows and release runtime assurance/u);

  const browser = normalized.slice(browserStart, personalSmokeStart);
  assert.match(browser, /needs: impact/u);
  assert.match(browser, /needs\.impact\.outputs\.browserWorker/u);
  assert.match(browser, /- name: Install Playwright Chromium/u);
  assert.match(browser, /run: npx playwright install --only-shell chromium/u);
  assert.match(browser, /- name: Test Browser Worker/u);
  assert.match(browser, /run: npm run test:browser-worker/u);
  assert.match(browser, /- name: Build Browser Worker/u);
  assert.match(browser, /run: npm run build --workspace @vs-code-gpt\/browser-worker/u);

  const personalSmoke = normalized.slice(personalSmokeStart, workspaceUnitStart);
  assert.match(personalSmoke, /needs: impact/u);
  assert.match(personalSmoke, /needs\.impact\.outputs\.mcpGateway == 'true'/u);
  assert.match(personalSmoke, /run: npx playwright install --with-deps chromium/u);
  assert.match(personalSmoke, /run: npm run smoke:browser:personal-frames/u);
  assert.match(personalSmoke, /PERSONAL_SMOKE_HEADFUL: "1"\n\s+run: xvfb-run -a npm run smoke:browser:personal-frames/u);

  const workspaceUnit = normalized.slice(workspaceUnitStart, workspaceIntegrationShard1Start);
  assert.match(workspaceUnit, /needs: impact/u);
  assert.match(workspaceUnit, /run: npm run test:workspace-agent:unit/u);
  assert.doesNotMatch(workspaceUnit, /test:workspace-agent:integration/u);

  const workspaceIntegrationShard1 = normalized.slice(workspaceIntegrationShard1Start, workspaceIntegrationShard2Start);
  assert.match(workspaceIntegrationShard1, /needs: impact/u);
  assert.match(workspaceIntegrationShard1, /needs\.impact\.outputs\.workspaceAgent/u);
  assert.match(workspaceIntegrationShard1, /run: npm run test:workspace-agent:integration -- --shard=1\/2/u);
  assert.doesNotMatch(workspaceIntegrationShard1, /test:workspace-agent:unit/u);

  const workspaceIntegrationShard2 = normalized.slice(workspaceIntegrationShard2Start, workspaceAggregateStart);
  assert.match(workspaceIntegrationShard2, /needs: impact/u);
  assert.match(workspaceIntegrationShard2, /needs\.impact\.outputs\.workspaceAgent/u);
  assert.match(workspaceIntegrationShard2, /run: npm run test:workspace-agent:integration -- --shard=2\/2/u);
  assert.doesNotMatch(workspaceIntegrationShard2, /test:workspace-agent:unit/u);

  const workspaceAggregate = normalized.slice(workspaceAggregateStart, windowsDistributionStart);
  assert.match(workspaceAggregate, /- pr-workspace-agent-unit/u);
  assert.match(workspaceAggregate, /- pr-workspace-agent-integration-shard-1/u);
  assert.match(workspaceAggregate, /- pr-workspace-agent-integration-shard-2/u);
  assert.match(workspaceAggregate, /needs\.pr-workspace-agent-unit\.result/u);
  assert.match(workspaceAggregate, /needs\.pr-workspace-agent-integration-shard-1\.result/u);
  assert.match(workspaceAggregate, /needs\.pr-workspace-agent-integration-shard-2\.result/u);
  assert.doesNotMatch(workspaceAggregate, /actions\/checkout|setup-node|npm ci|test:workspace-agent/u);

  const windowsDistribution = normalized.slice(windowsDistributionStart, runtimeCoreStart);
  assert.match(windowsDistribution, /needs: impact/u);
  assert.match(windowsDistribution, /needs\.impact\.outputs\.windowsRuntime/u);
  assert.match(windowsDistribution, /run: pwsh -NoLogo -NoProfile -File deploy\/windows\/Test-WindowsDistribution\.ps1/u);
  assert.doesNotMatch(windowsDistribution, /check:release-runtime|check:persistence|check:materialization/u);

  const runtimeCore = normalized.slice(runtimeCoreStart, runtimeAggregateStart);
  assert.match(runtimeCore, /needs: impact/u);
  assert.match(runtimeCore, /needs\.impact\.outputs\.windowsRuntime/u);
  assert.match(runtimeCore, /run: npm run check:runtime-assurance:core/u);
  assert.doesNotMatch(runtimeCore, /Test-WindowsDistribution\.ps1/u);

  const runtimeAggregate = normalized.slice(runtimeAggregateStart, checkStart);
  assert.match(runtimeAggregate, /- pr-windows-distribution/u);
  assert.match(runtimeAggregate, /- pr-runtime-assurance-core/u);
  assert.match(runtimeAggregate, /needs\.pr-windows-distribution\.result/u);
  assert.match(runtimeAggregate, /needs\.pr-runtime-assurance-core\.result/u);
  assert.doesNotMatch(runtimeAggregate, /actions\/checkout|setup-node|npm ci|check:runtime-assurance/u);

  const check = normalized.slice(checkStart, mainStart);
  assert.match(check, /- pr-validation/u);
  assert.match(check, /- pr-browser-worker/u);
  assert.match(check, /- pr-personal-chrome-smoke/u);
  assert.match(check, /needs\.pr-personal-chrome-smoke\.result/u);
  assert.match(check, /- pr-workspace-agent/u);
  assert.match(check, /- pr-runtime-assurance/u);
  assert.match(check, /needs\.pr-validation\.result/u);
  assert.match(check, /needs\.pr-browser-worker\.result/u);
  assert.match(check, /needs\.pr-workspace-agent\.result/u);
  assert.match(check, /needs\.pr-runtime-assurance\.result/u);
  assert.doesNotMatch(check, /pr-workspace-agent-unit|pr-workspace-agent-integration-shard-1|pr-workspace-agent-integration-shard-2|pr-windows-distribution|pr-runtime-assurance-core/u);
});
test("keeps canonical CI free of Docker image lanes", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(workflow, /dockerGateway|dockerBrowser|dockerProxy|release-image-|docker\/build-push-action|deploy\/docker|deploy\/remote/u);
});

test("serializes all public release tags and dispatches for the shared Edge", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /^  group: public-release-edge$/mu);
  assert.doesNotMatch(workflow, /group: public-release-\$\{\{ inputs\.tag \|\| github\.ref_name \}\}/u);
  assert.match(workflow, /cancel-in-progress: false/u);
});

test("requires real passing Edge preparation security and CAS tests before deployment", async () => {
  const workflow = (await readFile(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8")).replaceAll("\r\n", "\n");
  const edge = workflow.slice(workflow.indexOf("\n  edge:\n"), workflow.indexOf("\n  publish:\n"));
  const guardStart = edge.indexOf("Reject release tags without authenticated Edge contract preparation");
  const deployStart = edge.indexOf("npm run deploy --workspace @mcp-access-stack/edge-gateway");
  assert.ok(guardStart >= 0 && guardStart < deployStart, "Edge security tests must run before Worker deploy");
  const guard = edge.slice(guardStart, edge.indexOf("\n      - name:", guardStart));
  assert.match(guard, /npm test --workspace @mcp-access-stack\/edge-gateway/u);
  assert.match(guard, /--runTestsByPath test\/runtime-telemetry-surfaces\.test\.ts test\/browser-runtime-routing\.test\.ts/u);
  const match = guard.match(/node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/u);
  assert.ok(match, "a failing security test or missing evidence must refuse deployment");
  const code = match[1].replace(/^          /gmu, "");
  const required = [
    "rejects unauthenticated explicit contract preparation before touching the session",
    "forwards authenticated exact-revision CAS preparation to the Durable Object",
    "preserves the expected-active CAS conflict instead of claiming preparation succeeded",
    "does not accept connector identity for contract preparation and fails closed without dedicated credential",
    "persists an exact candidate and returns an idempotent replay without changing preparedAt",
    "refuses competing candidates, incorrect CAS and malformed inputs without persistence",
  ];
  for (const title of required) assert.ok(guard.includes(title), "missing mandatory assertion: " + title);
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-edge-release-guard-"));
  const configPath = path.join(root, "services/mcp-edge-gateway/wrangler.jsonc");
  const reportPath = path.join(root, "edge-contract-preparation-tests.json");
  const verify = (expectedExit) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root, env: { ...process.env, RUNNER_TEMP: root },
      encoding: "utf8", timeout: 5000,
    });
    assert.equal(result.status, expectedExit, result.stderr);
    assert.equal(result.signal, null);
  };
  const report = (titles, success = true) => ({
    success, testResults: [{ assertionResults: titles.map((title) => ({ title, status: "passed" })) }],
  });
  try {
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ secrets: { required: ["MCP_CONTRACT_PREPARE_TOKEN"] } }), "utf8");
    await writeFile(reportPath, JSON.stringify(report(required)), "utf8");
    verify(0);
    await writeFile(reportPath, JSON.stringify(report(required.slice(1))), "utf8");
    verify(1);
    await writeFile(reportPath, JSON.stringify(report(required, false)), "utf8");
    verify(1);
    await writeFile(reportPath, JSON.stringify(report(required)), "utf8");
    await writeFile(configPath, JSON.stringify({ secrets: { required: [] } }), "utf8");
    verify(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("requires dedicated Edge contract preparation before the public release gate", async () => {
  const workflow = (await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  )).replaceAll("\r\n", "\n");
  const edgeStart = workflow.indexOf("\n  edge:\n");
  const publishStart = workflow.indexOf("\n  publish:\n");
  assert.ok(edgeStart >= 0 && publishStart > edgeStart);
  const edge = workflow.slice(edgeStart, publishStart);
  const ordered = [
    "Preflight contract rollout compatibility",
    "Preflight protected Edge contract preparation credential",
    "npm run deploy --workspace @mcp-access-stack/edge-gateway",
    "Explicitly prepare exact Edge contract with CAS",
    "Verify prepared Edge contract before publication",
  ];
  const positions = ordered.map((item) => edge.indexOf(item));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.match(edge, /MCP_CONTRACT_PREPARE_TOKEN: \$\{\{ secrets\.MCP_CONTRACT_PREPARE_TOKEN \}\}/u);
  assert.doesNotMatch(edge, /secrets\.MCP_CONNECTOR_TOKEN|secrets\.MCP_OWNER_TOKEN[^\s]*.*CONTRACT_PREPARE_TOKEN/u);
  assert.match(edge, /expectedActiveContractRevision:\$active,expectedCandidateContractRevision:\$candidate/u);
  assert.match(edge, /refusing deploy/u);
  assert.match(edge, /transport result unknown; refusing retry/u);
});

test("keeps public release workflow free of Docker and GHCR image publication", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(workflow, /release-image-|docker\/build-push-action|docker\/login-action|deploy\/docker|deploy\/remote|gateway-digest|proxy-digest|browser-worker-digest/u);
});
