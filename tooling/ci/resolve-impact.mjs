import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const IMPACT_KEYS = [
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
  "rootBroad",
];

const ROOT_BROAD_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "tsconfig.jest.json",
  "jest.config.ts",
  "jest.preset.ts",
]);

export function classifyChangedPaths(changedPaths) {
  const normalized = [...new Set(changedPaths.map(normalizePath).filter(Boolean))];
  const impact = emptyImpact(normalized);

  if (normalized.length === 0) {
    applyBroadImpact(impact);
    return impact;
  }

  const nonDocs = normalized.filter((filePath) => !isDocumentationPath(filePath));
  if (nonDocs.length === 0) {
    impact.docsOnly = true;
    return impact;
  }

  for (const repositoryPath of nonDocs) {
    classifyPath(repositoryPath, impact);
  }

  expandDependencies(impact);
  impact.docsOnly = false;
  return impact;
}

export function resolveChangedPaths(baseSha, headSha, cwd = process.cwd()) {
  if (![baseSha, headSha].every((value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value))) {
    throw new Error("Both base and head must be full lowercase commit SHAs.");
  }
  const stdout = execFileSync(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", `${baseSha}...${headSha}`, "--"],
    { cwd, windowsHide: true },
  );
  const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
  if (decoded === "") return [];
  if (!decoded.endsWith("\0")) throw new Error("Malformed NUL-delimited Git paths.");
  const paths = decoded.slice(0, -1).split("\0");
  if (paths.some((path) => !path || path.includes("\\") || /[\u0001-\u001f\u007f]/u.test(path) || path !== path.trim())) {
    throw new Error("Ambiguous Git path; use broad coverage.");
  }
  return paths;
}

export function writeGithubOutputs(result, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return;
  const lines = [
    ...IMPACT_KEYS.map((key) => `${key}=${result[key] ? "true" : "false"}`),
    `docsOnly=${result.docsOnly ? "true" : "false"}`,
    `resolverFailed=${result.resolverFailed ? "true" : "false"}`,
    `changedPathsJson=${JSON.stringify(result.changedPaths)}`,
  ];
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function classifyPath(repositoryPath, impact) {
  if (repositoryPath.startsWith(".github/")) {
    applyBroadImpact(impact);
    return;
  }

  const projectPath = stripProjectPrefix(repositoryPath);
  if (projectPath === null) {
    applyBroadImpact(impact);
    return;
  }

  if (ROOT_BROAD_FILES.has(projectPath)) {
    applyBroadImpact(impact);
    return;
  }
  if (projectPath.startsWith("packages/mcp-core/")) {
    impact.shared = true;
    return;
  }
  if (projectPath.startsWith("packages/edge-protocol/")) {
    impact.edgeProtocol = true;
    return;
  }
  if (projectPath.startsWith("packages/mcp-owner-auth/")) {
    impact.updateControl = true;
    impact.edgeGateway = true;
    return;
  }
  if (projectPath.startsWith("packages/update-control-contract/")) {
    impact.updateControl = true;
    return;
  }
  if (projectPath.startsWith("services/oracle-release-orchestrator/")) {
    impact.updateControl = true;
    return;
  }
  if (projectPath.startsWith("services/update-control-worker/")) {
    impact.updateControl = true;
    return;
  }
  if (projectPath.startsWith("services/workspace-agent/")) {
    impact.workspaceAgent = true;
    return;
  }
  if (projectPath.startsWith("services/mcp-gateway/")) {
    impact.mcpGateway = true;
    return;
  }
  if (projectPath.startsWith("services/mcp-edge-gateway/")) {
    impact.edgeGateway = true;
    return;
  }
  if (projectPath.startsWith("services/browser-worker/")) {
    impact.browserWorker = true;
    return;
  }
  if (projectPath.startsWith("deploy/windows/")) {
    impact.windowsRuntime = true;
    impact.operationsTooling = true;
    return;
  }
  // Sealed maintenance runs in the existing Linux and Update Control lanes.
  if (/^tooling\/(?:vm1[_-]|sealed_|maintenance_with_sealed_slot\.|preparer-(?:contract|worker)\.|oracle-runtime-maintenance\.)/u.test(projectPath)) {
    impact.linuxRuntime = true;
    impact.operationsTooling = true;
    impact.updateControl = true;
    return;
  }
  if (projectPath.startsWith("deploy/linux/") || projectPath.startsWith("config/linux-")) {
    impact.linuxRuntime = true;
    impact.operationsTooling = true;
    return;
  }
  // These scripts are exercised by test:oracle-release-orchestrator.
  if (/^tooling\/(?:oracle-git-receipt-rehearsal|oracle-update-migration-(?:export|staging)|oracle-release-orchestrator-entrypoints)(?:\.test)?\.mjs$/u.test(projectPath)) {
    impact.updateControl = true;
    impact.operationsTooling = true;
    return;
  }
  // The personal Chrome smoke drives the gateway's companion bridge and extension.
  if (projectPath.startsWith("tooling/smoke/browser/personal-")) {
    impact.mcpGateway = true;
    impact.operationsTooling = true;
    return;
  }
  if (
    projectPath.startsWith("deploy/") ||
    projectPath.startsWith("operations/") ||
    projectPath.startsWith("tooling/") ||
    projectPath.startsWith("config/")
  ) {
    impact.operationsTooling = true;
    return;
  }

  applyBroadImpact(impact);
}

function expandDependencies(impact) {
  if (impact.rootBroad) return;

  if (impact.shared) {
    impact.workspaceAgent = true;
    impact.mcpGateway = true;
    impact.browserWorker = true;
    impact.windowsRuntime = true;
    impact.linuxRuntime = true;
  }
  if (impact.edgeProtocol) {
    impact.updateControl = true;
    impact.mcpGateway = true;
    impact.edgeGateway = true;
    impact.windowsRuntime = true;
    impact.linuxRuntime = true;
  }
  if (impact.workspaceAgent) {
    impact.mcpGateway = true;
    impact.windowsRuntime = true;
    impact.linuxRuntime = true;
  }
  if (impact.mcpGateway) {
    impact.edgeGateway = true;
    impact.windowsRuntime = true;
    impact.linuxRuntime = true;
  }
}

function applyBroadImpact(impact) {
  for (const key of IMPACT_KEYS) impact[key] = true;
  impact.docsOnly = false;
}

function emptyImpact(changedPaths) {
  return {
    ...Object.fromEntries(IMPACT_KEYS.map((key) => [key, false])),
    docsOnly: false,
    resolverFailed: false,
    changedPaths,
  };
}

function normalizePath(value) {
  return String(value ?? "").trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

function stripProjectPrefix(repositoryPath) {
  return repositoryPath;
}

function isDocumentationPath(repositoryPath) {
  if (repositoryPath.endsWith(".md")) return true;
  const projectPath = stripProjectPrefix(repositoryPath);
  return projectPath?.startsWith("docs/") ?? false;
}

function parseArguments(argv) {
  const options = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument?.startsWith("--")) continue;
    const name = argument.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}.`);
    options.set(name, value);
    index += 1;
  }
  return options;
}

function runCli() {
  const args = parseArguments(process.argv.slice(2));
  const baseSha = args.get("base");
  const headSha = args.get("head");
  let result;
  try {
    result = classifyChangedPaths(resolveChangedPaths(baseSha, headSha));
  } catch (error) {
    result = classifyChangedPaths(["__resolver_failure__"]);
    result.resolverFailed = true;
    result.resolverError = error instanceof Error ? error.message : String(error);
  }
  writeGithubOutputs(result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli();
}
