import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { officialNode, TAR_OPTIONS, VERSION } from "./Build-CampaignRunnerLinux.mjs";
import { sha256File } from "./Verify-CampaignRunnerLinux.mjs";
import { ubuntuLibraryPath, ubuntuPackageName, verifyVm2BrowserDirectory, vm2ChromiumPath, vm2RuntimeInventory,
  VM2_GATEWAY_MODULES, VM2_MANIFEST_NAME }
  from "./Verify-Vm2BrowserRuntime.mjs";

const worker = "services/browser-worker";
const shared = "packages/mcp-core";
const gateway = "services/mcp-gateway";
const run = (bin, args, cwd, { capture = false, env = process.env } = {}) => {
  const result = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 240_000,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" });
  if (result.error || result.status !== 0) throw new Error("VM2_ARTIFACT_COMMAND_FAILED: " + basename(bin));
  return result.stdout?.trim();
};

async function copyOwnedFiles(source, target, allowInternalLinks = false) {
  const root = await realpath(source);
  await cp(root, target, {
    recursive: true, dereference: allowInternalLinks,
    async filter(path) {
      if (!allowInternalLinks && (await lstat(path)).isSymbolicLink()) throw new Error("VM2_ARTIFACT_BUILD_LINK");
      const resolved = await realpath(path);
      if (resolved !== root && !resolved.startsWith(root + sep)) throw new Error("VM2_ARTIFACT_BUILD_LINK_ESCAPE");
      return true;
    },
  });
}

const dejavuAliases = [
  "AUTHORS", "BUGS", "README.md", "changelog.Debian.gz", "langcover.txt.gz", "status.txt.gz", "unicover.txt.gz",
];

async function requireNonemptyFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || !info.size || await realpath(path) !== path) {
    throw new Error("VM2_ARTIFACT_FONT_DOCUMENTATION");
  }
}

/** The Noble Core package links seven docs to its matching Mono package.
 * Keep their bytes and both copyright notices, never borrow runner docs or
 * copy Mono's fonts, and apply the ordinary containment rule to every link. */
export async function copyVm2NativePayload(native, monoArchiveTree, target) {
  const nativeRoot = await realpath(native);
  const monoRoot = await realpath(monoArchiveTree);
  const core = join(nativeRoot, "usr/share/doc/fonts-dejavu-core");
  const monoSource = join(monoRoot, "usr/share/doc/fonts-dejavu-mono");
  await requireNonemptyFile(join(core, "copyright"));
  for (const name of dejavuAliases) {
    const alias = join(core, name);
    if (!(await lstat(alias)).isSymbolicLink() || await readlink(alias) !== "../fonts-dejavu-mono/" + name) {
      throw new Error("VM2_ARTIFACT_FONT_DOCUMENTATION_LINK");
    }
  }
  const docs = ["copyright", ...dejavuAliases];
  for (const name of docs) await requireNonemptyFile(join(monoSource, name));
  const monoDestination = join(dirname(core), "fonts-dejavu-mono");
  await mkdir(monoDestination);
  for (const name of docs) {
    await copyFile(join(monoSource, name), join(monoDestination, name), constants.COPYFILE_EXCL);
  }
  await copyOwnedFiles(nativeRoot, target, true);
}

async function fetchDejavuDocumentation(native, scratch) {
  const index = await readFile(join(native, "packages.v1.tsv"), "utf8");
  const core = index.split("\n").map(line => line.split("\t")).filter(row => row[0] === "fonts-dejavu-core");
  if (core.length !== 1 || core[0].length !== 4 || core[0][2] !== "all" ||
      !/^[A-Za-z0-9.+:~_-]+$/u.test(core[0][1]) || !/^[a-f0-9]{64}$/u.test(core[0][3])) {
    throw new Error("VM2_ARTIFACT_FONT_CORE_IDENTITY");
  }
  const version = core[0][1];
  const directory = await mkdtemp(join(scratch, "font-docs-"));
  const pkg = "fonts-dejavu-mono";
  run("apt", ["download", pkg + "=" + version], directory);
  const debs = (await readdir(directory)).filter(file => file.endsWith(".deb"));
  if (debs.length !== 1) throw new Error("VM2_ARTIFACT_FONT_DOCUMENTATION_IDENTITY");
  const deb = join(directory, debs[0]);
  await requireNonemptyFile(deb);
  if (run("dpkg-deb", ["-f", deb, "Package"], directory, { capture: true }) !== pkg ||
      run("dpkg-deb", ["-f", deb, "Version"], directory, { capture: true }) !== version ||
      run("dpkg-deb", ["-f", deb, "Architecture"], directory, { capture: true }) !== "all") {
    throw new Error("VM2_ARTIFACT_FONT_DOCUMENTATION_IDENTITY");
  }
  const tree = join(directory, "contents");
  run("dpkg-deb", ["-x", deb, tree], directory);
  await writeFile(join(native, "documentation-packages.v1.tsv"),
    [pkg, version, "all", await sha256File(deb)].join("\t") + "\n", { flag: "wx" });
  return tree;
}

async function prepareTree(source, staging, scratch) {
  for (const file of ["package.json", "package-lock.json"]) {
    await cp(join(source, file), join(staging, file));
  }
  for (const part of [worker, shared]) {
    await mkdir(join(staging, part), { recursive: true });
    await cp(join(source, part, "package.json"), join(staging, part, "package.json"));
  }
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--workspace", worker, "--workspace", shared,
    "--include-workspace-root=false", "--no-audit", "--no-fund"], staging);
  // The two npm workspace symlinks must not point at a checkout in the payload.
  // The worker runs from its own staged dist; the shared workspace is copied
  // into node_modules as real files, retaining npm's production dependencies.
  for (const [name, expected] of [["@vs-code-gpt/browser-worker", worker], ["@vs-code-gpt/shared", shared]]) {
    const path = join(staging, "node_modules", name);
    if (!(await lstat(path)).isSymbolicLink() || await realpath(path) !== join(staging, expected)) {
      throw new Error("VM2_ARTIFACT_WORKSPACE_LINK");
    }
    await rm(path);
    if (expected === shared) await cp(join(staging, shared), path, { recursive: true });
  }

  const gatewayDir = join(staging, gateway, "dist/browser");
  await mkdir(gatewayDir, { recursive: true });
  await writeFile(join(staging, gateway, "package.json"), '{"type":"module","private":true}\n');
  for (const name of VM2_GATEWAY_MODULES) {
    await cp(join(source, gateway, "dist/browser", name), join(gatewayDir, name));
  }
  await copyOwnedFiles(join(source, worker, "dist"), join(staging, worker, "dist"));
  await copyOwnedFiles(join(source, shared, "dist"), join(staging, "node_modules/@vs-code-gpt/shared/dist"));

  // Qualified Ubuntu 24.04 apt payloads and Playwright's lockfile browser.
  // This existing helper writes only inside scratch and downloads .deb files;
  // no package is installed into the OS.
  run("bash", [join(source, "deploy/linux/Prepare-McpBrowserRuntime.sh"),
    "--source-root", staging, "--execute"], scratch);
  // Copy only contained Debian soname links as plain files so extraction does
  // not depend on ambient host links and the full inventory stays link-free.
  const native = join(staging, "runtime/native-libs");
  const flattened = join(scratch, "native-flat");
  await copyVm2NativePayload(native, await fetchDejavuDocumentation(native, scratch), flattened);
  await rm(native, { recursive: true });
  await cp(flattened, native, { recursive: true });
  for (const path of ["node_modules/.bin", "node_modules/.package-lock.json", worker + "/node_modules/.bin",
    "packages", "package.json", "package-lock.json"]) await rm(join(staging, path), { recursive: true, force: true });
  await officialNode(staging, scratch);
}

const nativeLibraryPath = "runtime/native-libs/usr/lib/x86_64-linux-gnu";

function ubuntuPackage(path, canonical, cwd, env) {
  // usrmerge can make the on-disk path differ from the path in dpkg's index.
  for (const query of new Set([path, canonical, canonical.replace(/^\/usr(?=\/lib)/u, "")])) {
    const result = spawnSync("/usr/bin/dpkg-query", ["-S", "--", query], {
      cwd, env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0) continue;
    const suffix = ": " + query;
    const owner = result.stdout.trimEnd();
    if (owner.endsWith(suffix) && ubuntuPackageName.test(owner.slice(0, -suffix.length))) {
      return owner.slice(0, -suffix.length);
    }
  }
  throw new Error("VM2_ARTIFACT_UNDECLARED_UBUNTU_LIBRARY");
}

async function observeUbuntuBase(directory, browserPath) {
  const root = await realpath(directory);
  const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", LD_LIBRARY_PATH: join(root, nativeLibraryPath) };
  // PATH and loader environment are fixed. Only the full Chromium executable
  // selected from the repository-lockfile Playwright distribution is inspected.
  const output = run("/usr/bin/ldd", [join(root, browserPath)], root, { env, capture: true });
  const baseline = new Map();
  for (const line of output.split("\n").map(value => value.trim())) {
    if (/^linux-vdso\.so\.1\s+\(0x[0-9a-f]+\)$/iu.test(line)) continue;
    const path = /^(?:[^\s]+ => )?(\/[^\s]+)\s+\(0x[0-9a-f]+\)$/iu.exec(line)?.[1];
    if (!path) throw new Error("VM2_ARTIFACT_CHROMIUM_LINKAGE");
    const canonical = await realpath(path);
    if (canonical.startsWith(root + sep)) continue;
    if (!ubuntuLibraryPath.test(path) || !ubuntuLibraryPath.test(canonical)) {
      throw new Error("VM2_ARTIFACT_UNDECLARED_UBUNTU_LIBRARY");
    }
    if (baseline.has(canonical)) continue;
    const info = await lstat(canonical);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error("VM2_ARTIFACT_UNTRUSTED_UBUNTU_LIBRARY");
    }
    const pkg = ubuntuPackage(path, canonical, root, env);
    const version = run("/usr/bin/dpkg-query", ["-W", "-f=${Version}", "--", pkg], root, { env, capture: true });
    baseline.set(canonical, { path: canonical, package: pkg, version, sha256: await sha256File(canonical) });
  }
  return [...baseline.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

async function qualifyExtracted(directory, scratch, pinned) {
  const result = await verifyVm2BrowserDirectory(directory, pinned);
  if (JSON.stringify(await observeUbuntuBase(directory, result.browserPath)) !== JSON.stringify(result.ubuntuBase)) {
    throw new Error("VM2_ARTIFACT_UBUNTU_BASE_CHANGED");
  }
  const node = join(directory, "runtime/node");
  const writable = await mkdtemp(join(scratch, "browser-home-"));
  const fontConfig = join(writable, "fonts.conf");
  await writeFile(fontConfig, '<?xml version="1.0"?><fontconfig><dir>' +
    join(directory, "runtime/native-libs/usr/share/fonts") + "</dir><cachedir>" +
    join(writable, "font-cache") + "</cachedir></fontconfig>\n");
  const env = {
    PATH: "/usr/bin:/bin", HOME: writable, TMPDIR: writable, PLAYWRIGHT_BROWSERS_PATH: "0",
    LD_LIBRARY_PATH: join(directory, nativeLibraryPath),
    FONTCONFIG_FILE: fontConfig,
  };
  if (run(node, ["--version"], directory, { env, capture: true }) !== VERSION) {
    throw new Error("VM2_ARTIFACT_NODE_VERSION");
  }
  const workerEntry = join(directory, worker, "dist/server.js");
  const refused = spawnSync(node, [workerEntry, "--browser-only-inherited"], {
    cwd: directory, env, encoding: "utf8", timeout: 10_000,
  });
  if (refused.status !== 1 || !refused.stderr?.includes("Dedicated Linux Worker IPC is required")) {
    throw new Error("VM2_ARTIFACT_B_WITHOUT_IPC");
  }

  // Qualify the actual archived executable, not a CI fixture or host browser.
  run(node, ["--input-type=module", "-e",
    'import { chromium } from "playwright";' +
    'import { launchBrowserOnlyInstalledWorker } from "./services/mcp-gateway/dist/browser/browser-only-installed-worker.js";' +
    'import assert from "node:assert/strict";' +
    'const worker = await import("./services/browser-worker/dist/browser-only-inherited-server.js");' +
    'assert.equal(typeof worker.startBrowserOnlyInheritedWorker, "function");' +
    'assert.equal(await launchBrowserOnlyInstalledWorker(), null);' +
    'assert.equal(chromium.executablePath(), process.argv[1]);' +
    'const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true, headless: true });' +
    'try { const page = await browser.newPage(); await page.setContent("<title>MCP VM2 package</title>");' +
    'assert.equal(await page.title(), "MCP VM2 package"); } finally { await browser.close(); }',
  join(directory, result.browserPath)], directory, { env });
  return result;
}

async function main(args) {
  const [source, sourceCommit, ciRunId, file] = args;
  if (args.length !== 4 || !/^[a-f0-9]{40}$/.test(sourceCommit) || !/^[1-9][0-9]{0,15}$/.test(ciRunId) ||
      basename(file) !== "mcp-v3-vm2-browser-runtime-" + sourceCommit + ".tar.gz" ||
      process.platform !== "linux" || process.arch !== "x64" || process.getuid?.() === 0 || process.version !== VERSION) {
    throw new Error("VM2_ARTIFACT_BUILD_INPUT");
  }
  const root = await realpath(source);
  const output = resolve(file);
  if (run("git", ["rev-parse", "HEAD"], root, { capture: true }) !== sourceCommit ||
      run("git", ["status", "--porcelain=v1"], root, { capture: true }) !== "") {
    throw new Error("VM2_ARTIFACT_SOURCE_NOT_CLEAN_SHA");
  }
  const scratch = await mkdtemp(join(dirname(output), ".vm2-browser-build-"));
  const staging = join(scratch, "staging");
  try {
    await mkdir(staging, { mode: 0o700 });
    await prepareTree(root, staging, scratch);
    const lockSha256 = await sha256File(join(root, "package-lock.json"));
    const { version: playwrightVersion } = JSON.parse(await readFile(join(staging, "node_modules/playwright/package.json")));
    const { browsers } = JSON.parse(await readFile(join(staging, "node_modules/playwright-core/browsers.json")));
    const chromiumRevision = browsers.find(browser => browser.name === "chromium")?.revision;
    const pinned = { sourceCommit, ciRunId };
    const files = await vm2RuntimeInventory(staging);
    const ubuntuBase = await observeUbuntuBase(staging, vm2ChromiumPath(files, chromiumRevision));
    await writeFile(join(staging, VM2_MANIFEST_NAME), JSON.stringify({
      schemaVersion: 1, format: "mcp-v3-vm2-browser-runtime", target: "auxiliary", activation: "off",
      platform: "ubuntu-24.04-amd64", ...pinned, lockSha256, nodeVersion: VERSION, playwrightVersion, chromiumRevision,
      files, ubuntuBase,
    }) + "\n", { flag: "wx" });
    const packed = join(scratch, basename(output));
    run("tar", [...TAR_OPTIONS, "-czf", packed, "-C", staging, "."], scratch);
    const extracted = join(scratch, "extracted");
    await mkdir(extracted, { mode: 0o700 });
    run("tar", ["-xzf", packed, "--no-same-owner", "-C", extracted], scratch);
    const verified = await qualifyExtracted(extracted, scratch, pinned);
    const sha256 = await sha256File(packed);
    await copyFile(packed, output, constants.COPYFILE_EXCL);
    try {
      await writeFile(output + ".sha256", sha256 + "  " + basename(output) + "\n", { flag: "wx" });
    } catch (error) {
      await rm(output, { force: true });
      throw error;
    }
    console.log(JSON.stringify({ status: "verified", ...pinned, files: verified.files, sha256 }));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write("VM2_ARTIFACT_BUILD_FAILED: " + error.message + "\n");
    process.exitCode = 1;
  }
}
