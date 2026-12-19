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

const debName = /^[a-z0-9][a-z0-9+.-]{0,100}$/u;
const debVersion = /^[A-Za-z0-9.+:~_-]{1,100}$/u;
const debArch = /^(?:amd64|all)$/u;
const sha = /^[a-f0-9]{64}$/u;
const docBase = "usr/share/doc/";
const beneath = (root, child) => child.startsWith(root + sep);

async function requireNonemptyFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || !info.size || await realpath(path) !== path) {
    throw new Error("VM2_ARTIFACT_FONT_DOCUMENTATION: " + basename(path));
  }
}

async function nativePackageIndex(root) {
  const index = new Map();
  const lines = (await readFile(join(root, "packages.v1.tsv"), "utf8")).trimEnd().split("\n");
  for (const line of lines) {
    const [name, version, arch, digest, extra] = line.split("\t");
    if (extra !== undefined || !debName.test(name) || !debVersion.test(version ?? "") ||
        !debArch.test(arch ?? "") || !sha.test(digest ?? "") || index.has(name)) {
      throw new Error("VM2_ARTIFACT_DOC_RUNTIME_INDEX");
    }
    index.set(name, { name, version, arch, sha256: digest });
  }
  return index;
}

export function proveVm2DocSource(group, metadata) {
  const provider = metadata(group.provider, group.version);
  const sources = group.owners.map(owner => {
    const record = metadata(owner.name, owner.version);
    if (!record || record.name !== owner.name || record.version !== owner.version ||
        record.arch !== owner.arch || record.sha256 !== owner.sha256) throw new Error("VM2_ARTIFACT_DOC_OWNER");
    return record;
  });
  if (!provider || provider.name !== group.provider || provider.version !== group.version ||
      !debArch.test(provider.arch) || !sha.test(provider.sha256) ||
      !debName.test(provider.source ?? "") || !debVersion.test(provider.sourceVersion ?? "") ||
      sources.some(owner => owner.source !== provider.source || owner.sourceVersion !== provider.sourceVersion)) {
    throw new Error("VM2_ARTIFACT_DOC_SOURCE");
  }
  return provider;
}

function aptPackage(name, version, cwd) {
  const records = new Map();
  const output = run("apt-cache", ["show", name + "=" + version], cwd, { capture: true });
  for (const block of output.split(/\n\n+/u)) {
    const entry = Object.fromEntries([...block.matchAll(/^([A-Za-z0-9-]+): (.+)$/gmu)].map(match => match.slice(1)));
    if (entry.Package !== name || entry.Version !== version || !debArch.test(entry.Architecture ?? "") ||
        !sha.test(entry.SHA256 ?? "") || !/^pool\/main\/[A-Za-z0-9./+_-]+\.deb$/u.test(entry.Filename ?? "") ||
        !/^[1-9][0-9]{0,8}$/u.test(entry.Size ?? "")) continue;
    const source = /^([a-z0-9][a-z0-9+.-]*)(?: \(([^)]+)\))?$/u.exec(entry.Source ?? name);
    if (!source || !debVersion.test(source[2] ?? version)) throw new Error("VM2_ARTIFACT_DOC_SOURCE");
    const value = { name, version, arch: entry.Architecture, sha256: entry.SHA256, bytes: Number(entry.Size),
      source: source[1], sourceVersion: source[2] ?? version };
    records.set(JSON.stringify(value), value);
  }
  const [candidate] = records.values();
  const origin = run("apt-cache", ["madison", name], cwd, { capture: true });
  const archives = origin.split("\n").map(line => line.split("|").map(value => value.trim()))
    .filter(([pkg, pinned]) => pkg === name && pinned === version);
  if (records.size !== 1 || !archives.length || archives.some(([, , repository]) =>
      !/^(?:https?:\/\/(?:[a-z0-9.-]+\.)?archive\.ubuntu\.com\/ubuntu\/?|https?:\/\/security\.ubuntu\.com\/ubuntu\/?|(?:mirror\+)?file:\/etc\/apt\/apt-mirrors\.txt) noble(?:-updates|-security)?\/main amd64 Packages$/u.test(repository ?? ""))) {
    throw new Error("VM2_ARTIFACT_DOC_APT_METADATA");
  }
  return candidate;
}

function fetchVm2DocProvider(group, scratch) {
  const identity = proveVm2DocSource(group, (name, version) => aptPackage(name, version, scratch));
  const candidate = run("apt-cache", ["policy", identity.name], scratch, { capture: true }).match(/^\s*Candidate: (\S+)$/mu)?.[1];
  if (candidate !== identity.version || identity.bytes > 16_000_000) throw new Error("VM2_ARTIFACT_DOC_APT_CANDIDATE");
  return download();
  async function download() {
    const directory = await mkdtemp(join(scratch, "font-docs-"));
    run("apt", ["download", "-o", "APT::Get::AllowUnauthenticated=false", identity.name + "=" + identity.version], directory);
    const debs = (await readdir(directory)).filter(file => file.endsWith(".deb"));
    if (debs.length !== 1) throw new Error("VM2_ARTIFACT_DOC_ARCHIVE");
    const deb = join(directory, debs[0]);
    await requireNonemptyFile(deb);
    if ((await lstat(deb)).size !== identity.bytes || await sha256File(deb) !== identity.sha256 ||
        [["Package", identity.name], ["Version", identity.version], ["Architecture", identity.arch]].some(([field, value]) =>
          run("dpkg-deb", ["-f", deb, field], directory, { capture: true }) !== value)) {
      throw new Error("VM2_ARTIFACT_DOC_ARCHIVE");
    }
    const tree = join(directory, "contents");
    run("dpkg-deb", ["-x", deb, tree], directory);
    return { ...identity, tree };
  }
}

/** Collect every broken link before fail-closed. Only a literal same-name
 * sibling doc link from an exact bundled package can trigger acquisition.
 * Unknown aliases, inherited host files, cycles and native-link errors
 * never turn into an install or a partial bundle. */
export async function copyVm2NativePayload(native, target, acquireDocs) {
  const root = await realpath(native);
  const packages = await nativePackageIndex(root);
  const groups = new Map();
  const issues = [];
  const provenance = [];
  let links = 0;
  async function inspect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { await inspect(path); continue; }
      if (!entry.isSymbolicLink()) continue;
      const relative = path.slice(root.length + 1);
      const raw = await readlink(path);
      if (++links > 128 || raw.startsWith("/") || !beneath(root, resolve(directory, raw))) {
        issues.push(relative + ": link escape or limit");
        continue;
      }
      try {
        const resolved = await realpath(path);
        if (!beneath(root, resolved) || !(await lstat(resolved)).isFile()) issues.push(relative + ": unsafe link");
        continue;
      } catch (error) {
        if (error.code !== "ENOENT") { issues.push(relative + ": " + (error.code ?? "unresolved")); continue; }
      }
      const file = /^usr\/share\/doc\/([a-z0-9][a-z0-9+.-]*)\/([A-Za-z0-9][A-Za-z0-9_.+-]{0,150})$/u.exec(relative);
      const alias = /^\.\.\/([a-z0-9][a-z0-9+.-]{0,100})\/([A-Za-z0-9][A-Za-z0-9_.+-]{0,150})$/u.exec(raw);
      const owner = file && packages.get(file[1]);
      if (!owner || !alias || alias[2] !== file[2] || packages.has(alias[1])) {
        issues.push(relative + ": missing native or unsupported doc link");
        continue;
      }
      let group = groups.get(alias[1]);
      if (!group) {
        if (groups.size >= 6) { issues.push(relative + ": doc provider limit"); continue; }
        group = { provider: alias[1], version: owner.version, owners: [], files: new Set(["copyright"]), from: [] };
        groups.set(alias[1], group);
      }
      if (group.version !== owner.version) { issues.push(relative + ": mixed doc owner versions"); continue; }
      if (!group.owners.includes(owner)) group.owners.push(owner);
      group.files.add(alias[2]);
      group.from.push(relative);
    }
  }
  await inspect(root);
  for (const group of groups.values()) {
    try {
      const doc = await acquireDocs(group);
      const source = join(await realpath(doc.tree), docBase, group.provider);
      const destination = join(root, docBase, group.provider);
      for (const file of group.files) await requireNonemptyFile(join(source, file));
      if (await realpath(dirname(destination)) !== dirname(destination)) throw new Error("VM2_ARTIFACT_DOC_DESTINATION");
      await mkdir(destination);
      for (const file of group.files) {
        await copyFile(join(source, file), join(destination, file), constants.COPYFILE_EXCL);
      }
      provenance.push([doc.name, doc.version, doc.arch, doc.sha256, doc.source, doc.sourceVersion].join("\t"));
    } catch (error) {
      issues.push(group.provider + ": " + (error.message ?? "failed") + "; " + group.from.join(", "));
    }
  }
  for (const name of packages.keys()) {
    try {
      const notice = await realpath(join(root, docBase, name, "copyright"));
      if (!beneath(resolve(root, docBase), notice)) throw new Error("VM2_ARTIFACT_DOC_NOTICE_ESCAPE");
      await requireNonemptyFile(notice);
    } catch {
      issues.push(docBase + name + "/copyright: absent, empty or untrusted");
    }
  }
  if (issues.length) throw new Error("VM2_ARTIFACT_DOC_CLOSURE:\n" + issues.join("\n"));
  if (provenance.length) {
    await writeFile(join(root, "documentation-packages.v1.tsv"), provenance.sort().join("\n") + "\n", { flag: "wx" });
  }
  await copyOwnedFiles(root, target, true);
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
  await copyVm2NativePayload(native, flattened, group => fetchVm2DocProvider(group, scratch));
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
