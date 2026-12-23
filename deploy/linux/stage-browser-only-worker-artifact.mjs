import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import { hashTree } from "../../tooling/release/Verify-CampaignRunnerLinux.mjs";
import { browserOnlyNativeGroupArtifactFiles, readBrowserOnlyNativeGroupArtifact } from
  "../../services/browser-worker/drivers/direct/browser-only-native-group.ts";
export const browserOnlyNativeGroupArtifactPath = "deploy/linux/browser-only-native-group";
const groupObserverFiles = browserOnlyNativeGroupArtifactFiles.map(name => browserOnlyNativeGroupArtifactPath + "/" + name);

export const browserOnlyFixtureManifestName = "browser-only-worker-fixture-manifest.json";
const sourceCommitPattern = /^[0-9a-f]{40}(?![\s\S])/u;
const fixturePackages = ["packages/mcp-core", "services/browser-worker"];
const gateway = "services/mcp-gateway";
const edgeProtocol = "packages/edge-protocol";
const edgeProtocolLocation = "node_modules/@mcp-access-stack/edge-protocol";
export const browserOnlyVm2OffEntrypoints = Object.freeze([
  gateway + "/dist/browser-only-vm2-cli.js",
  "deploy/linux/mcp-vm2-snap-supervisor-preflight.py",
  "deploy/linux/mcp-vm2-snap-runtime-supervisor.py",
]);
const gatewayRuntimeFiles = [
  "package.json",
  "dist/browser-only-vm2-cli.js",
  "dist/browser/browser-only-installed-worker.js",
  "dist/browser/browser-only-inherited-worker-frame-source.js",
  "dist/browser/browser-only-worker-frame-client.js",
  "dist/browser/vm2-native-browser-bootstrap.js",
  "dist/browser/vm2-native-egress-witness.js",
  "dist/browser/native-cloud-viewer-adapter.js",
  "dist/browser/vm2-native-browser-control.js",
  "dist/edge/browser-only-inherited-peer.js",
  "dist/edge/browser-only-tabs-driver.js",
  "dist/edge/browser-only-wss-transport.js",
  "dist/edge/browser-only-bootstrap.js",
  "dist/edge/browser-only-initial-proof-signer.js",
  // This is the exact native BrowserExecutor/bridge and its runtime imports.
  // Do not copy the Companion CLI, state, or a mutable extension directory.
  "dist/edge/native-browser-provider-peer.js",
  "dist/edge/native-cloud-viewer-peer.js",
  "dist/edge/native-browser-provider-dispatch.js",
  "dist/mcp/operation-registry.js",
  "dist/companion/personal-browser-bridge.js",
  "dist/companion/personal-browser-cloud-policy.js",
  "dist/companion/personal-browser-accessibility.js",
  "dist/companion/personal-browser-action-policy.js",
  "dist/companion/personal-browser-dom-settle-assets.js",
  "dist/companion/personal-browser-extension-assets.js",
  "dist/companion/personal-browser-recording.js",
  "dist/companion/personal-browser-secret-handoff-assets.js",
  "dist/companion/personal-browser-snapshot-state.js",
  "dist/companion/personal-browser-task-inbox.js",
].map(path => gateway + "/" + path);
const requiredEntrypoints = [
  "packages/mcp-core/dist/index.js",
  "services/browser-worker/dist/server.js",
  "services/browser-worker/dist/browser-only-inherited-server.js",
  "services/browser-worker/dist/drivers/direct/vm2-native-chromium-context.js",
  edgeProtocolLocation + "/dist/index.js",
  edgeProtocolLocation + "/dist/browser-provider-tools.js",
  ...gatewayRuntimeFiles,
  ...browserOnlyVm2OffEntrypoints.slice(1),
  ...groupObserverFiles,
];

async function readOwnedFile(release, relative) {
  const file = join(release, relative);
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) {
    throw new Error("Fixture file is not a regular file under the staged root");
  }
  return readFile(file);
}

const sharedLocation = "node_modules/@vs-code-gpt/shared";
const dependencyRoots = ["zod", "playwright", "@modelcontextprotocol/sdk"];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const packageName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/u;
const browserPayload = /^(?:\.local-browsers|ms-playwright|chrome(?:\.exe)?|chromium(?:\.exe)?|chrome-headless-shell(?:\.exe)?|headless_shell(?:\.exe)?)$/u;

function permitsPlatform(rule, value) {
  if (!rule) return true;
  if (!Array.isArray(rule) || rule.some(item => typeof item !== "string")) throw new Error("Invalid locked platform");
  return !rule.includes("!" + value) && (rule.includes(value) || rule.includes("any") ||
    rule.every(item => item.startsWith("!")));
}

function dependencyClosure(lockBytes) {
  const lock = JSON.parse(lockBytes);
  if (lock?.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== "object") {
    throw new Error("Missing npm v3 fixture lock");
  }
  const included = new Map();
  function resolve(from, name, optional) {
    if (!packageName.test(name) || name.split("/").some(part => part === "." || part === "..")) {
      throw new Error("Invalid fixture dependency name");
    }
    let parent = from;
    while (true) {
      if (posix.basename(parent) !== "node_modules") {
        const candidate = posix.join(parent, "node_modules", name);
        if (Object.hasOwn(lock.packages, candidate)) return [candidate, lock.packages[candidate]];
      }
      if (!parent || parent === ".") break;
      parent = posix.dirname(parent);
      if (parent === ".") parent = "";
    }
    if (optional) return null;
    throw new Error("Unlocked fixture dependency");
  }
  function add(from, name, optional = false) {
    const dependency = resolve(from, name, optional);
    if (!dependency) return;
    const [location, record] = dependency;
    if (included.has(location)) return;
    if (!record || record.link || typeof record.version !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(record.integrity)) {
      throw new Error("Unpinned fixture dependency");
    }
    if (!permitsPlatform(record.os, process.platform) || !permitsPlatform(record.cpu, process.arch)) {
      if (optional) return;
      throw new Error("Incompatible fixture dependency");
    }
    included.set(location, { name: record.name ?? name, version: record.version, integrity: record.integrity });
    const production = { ...record.dependencies, ...record.optionalDependencies, ...record.peerDependencies };
    for (const dependencyName of Object.keys(production).sort()) {
      const optionalDependency = Object.hasOwn(record.optionalDependencies ?? {}, dependencyName);
      const optionalPeer = !Object.hasOwn(record.dependencies ?? {}, dependencyName) &&
        record.peerDependenciesMeta?.[dependencyName]?.optional === true;
      // Peer packages live next to the package, not in its own node_modules.
      let resolutionBase = location;
      if (Object.hasOwn(record.peerDependencies ?? {}, dependencyName) &&
          !Object.hasOwn(record.dependencies ?? {}, dependencyName) && !optionalDependency) {
        const nested = location.lastIndexOf("/node_modules/");
        resolutionBase = nested < 0 ? "" : location.slice(0, nested);
      }
      add(resolutionBase, dependencyName, optionalDependency || optionalPeer);
    }
  }
  for (const name of dependencyRoots) add("", name);
  add(gateway, "ws");
  // The protected Gateway challenge signer dynamically imports this exact locked npm alias.
  add(gateway, "edge-browser-jose");
  return new Map([...included].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

async function verifyPackageIdentity(release, location, expected) {
  const record = JSON.parse(await readOwnedFile(release, location + "/package.json"));
  if (record.name !== expected.name || record.version !== expected.version) {
    throw new Error("Fixture dependency identity mismatch");
  }
}

async function readFixtureManifest(release, sourceCommit) {
  if (!sourceCommitPattern.test(sourceCommit)) throw new Error("Missing exact fixture source commit");
  release = await realpath(release);
  const nativeGroupObserver = await readBrowserOnlyNativeGroupArtifact(join(release, browserOnlyNativeGroupArtifactPath));
  if (!nativeGroupObserver) throw new Error("Missing or modified OFF native group observer");
  const lockBytes = await readOwnedFile(release, "package-lock.json");
  const deps = dependencyClosure(lockBytes);
  for (const [location, record] of deps) await verifyPackageIdentity(release, location, record);
  const inventory = (await hashTree(release, { ignoreManifest: false }))
    .filter(({ path }) => path !== browserOnlyFixtureManifestName);
  const isBuilt = (file, pkg) => file === pkg + "/package.json" || file.startsWith(pkg + "/dist/");
  const dependencyLocations = [...deps.keys()];
  for (const { path } of inventory) {
    if (path.split("/").some(part => browserPayload.test(part))) throw new Error("Browser payload in staged fixture");
    if (path === "package-lock.json" || fixturePackages.some(pkg => isBuilt(path, pkg)) ||
        isBuilt(path, sharedLocation) || isBuilt(path, edgeProtocolLocation) ||
        gatewayRuntimeFiles.includes(path) || browserOnlyVm2OffEntrypoints.slice(1).includes(path) || groupObserverFiles.includes(path)) continue;
    if (!dependencyLocations.some(pkg => path.startsWith(pkg + "/") &&
        !path.slice(pkg.length + 1).startsWith("node_modules/"))) throw new Error("Unexpected file outside fixture closure");
  }
  const files = Object.fromEntries(inventory.map(({ path, sha256 }) => [path, sha256]));
  if ([...requiredEntrypoints, sharedLocation + "/dist/index.js"].some(path => !Object.hasOwn(files, path))) {
    throw new Error("Fixture entrypoint missing");
  }
  // The relocatable workspace copy has to be the same bytes as the built
  // workspace that is used by the separate opted-in fixture imports.
  const sharedFiles = entriesOf(files, "packages/mcp-core/");
  if (JSON.stringify(sharedFiles) !== JSON.stringify(entriesOf(files, sharedLocation + "/"))) {
    throw new Error("Fixture shared workspace copy differs");
  }
  const { version: workerVersion } = JSON.parse(await readOwnedFile(release, "services/browser-worker/package.json"));
  if (typeof workerVersion !== "string" || !workerVersion.length) throw new Error("Missing fixture worker version");
  return { schemaVersion: 4, kind: "browser-only-worker-ci-fixture", sourceCommit, workerVersion, nativeGroupObserver,
    vm2Runtime: "off-only-no-authority", lockSha256: digest(lockBytes), dependencies: Object.fromEntries(deps), files };
}

function entriesOf(files, prefix) {
  return Object.entries(files).filter(([path]) => path.startsWith(prefix))
    .map(([path, digest]) => [path.slice(prefix.length), digest]);
}

/** CI preparation only, not an installer, signature or runtime proof.
 * The caller pins the source, npm lock and OFF entries against an independent
 * trusted build; every portable file is inventoried. */
export async function verifyBrowserOnlyWorkerFixture(release, { sourceCommit, workerVersion, lockSha256, offEntrypointSha256 }) {
  try {
    release = await realpath(release);
    const manifest = JSON.parse(await readOwnedFile(release, browserOnlyFixtureManifestName));
    if (!/^[0-9a-f]{64}$/u.test(lockSha256) || manifest?.sourceCommit !== sourceCommit ||
        manifest.workerVersion !== workerVersion || manifest.lockSha256 !== lockSha256) return false;
    // An edited manifest cannot rebind a required OFF entrypoint to modified bytes.
    for (const path of browserOnlyVm2OffEntrypoints) {
      const expected = offEntrypointSha256?.[path];
      if (!/^[0-9a-f]{64}$/u.test(expected) || manifest.files?.[path] !== expected) return false;
    }
    // Deny missing/tampered launchers before re-hashing the installed closure.
    for (const path of requiredEntrypoints) {
      if (digest(await readOwnedFile(release, path)) !== manifest.files?.[path]) return false;
    }
    const actual = await readFixtureManifest(release, sourceCommit);
    return actual.workerVersion === workerVersion && actual.lockSha256 === lockSha256 &&
      JSON.stringify(manifest) === JSON.stringify(actual);
  } catch {
    return false;
  }
}

async function materializeDependency(root, release, location, record) {
  const source = join(root, location);
  const target = join(release, location);
  if (await realpath(source) !== source || !(await lstat(source)).isDirectory()) {
    throw new Error("Fixture dependency not physically installed");
  }
  await verifyPackageIdentity(root, location, record);
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, force: false, errorOnExist: true, filter: async item => {
    const parts = relative(source, item).split(sep);
    if (parts.includes("node_modules") || parts.some(part => browserPayload.test(part))) return false;
    const info = await lstat(item);
    if (!info.isDirectory() && !info.isFile()) throw new Error("Unsupported fixture dependency file");
    return true;
  } });
}

async function copyBuiltPackage(root, release, relative, destination = relative) {
  const source = join(root, relative);
  const staged = join(release, destination);
  await mkdir(staged, { recursive: true });
  await cp(join(source, "package.json"), join(staged, "package.json"));
  await cp(join(source, "dist"), join(staged, "dist"), { recursive: true });
}

async function copyOwnedArtifactFile(root, release, file) {
  const destination = join(release, file);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, await readOwnedFile(root, file), { flag: "wx", mode: 0o644 });
}

async function linkDependency(release, dependency, source) {
  const destination = join(release, "node_modules", dependency);
  await mkdir(dirname(destination), { recursive: true });
  await symlink(source, destination, "dir");
}

/** Test-only artifact staging. Implementation packages are copied as dist,
 * never linked from the worktree; third-party code comes from the locked install. */
export async function stageBrowserOnlyWorkerArtifact(root, release, { includeGateway = false, sourceCommit } = {}) {
  if (sourceCommit !== undefined && (!includeGateway || !sourceCommitPattern.test(sourceCommit))) {
    throw new Error("Manifest staging requires the checked out commit and Gateway build");
  }
  root = await realpath(root);
  const shared = "packages/mcp-core";
  await copyBuiltPackage(root, release, "services/browser-worker");
  if (includeGateway && sourceCommit === undefined) await copyBuiltPackage(root, release, gateway);
  await copyBuiltPackage(root, release, shared);
  if (sourceCommit === undefined) {
    // Only the synthetic native-group E2E uses the already-installed Playwright
    // browser. This path never writes the portable manifest or emits a bundle.
    await linkDependency(release, "@vs-code-gpt/shared", join(release, shared));
    for (const dep of dependencyRoots) await linkDependency(release, dep, join(root, "node_modules", dep));
    return;
  }
  const lockBytes = await readOwnedFile(root, "package-lock.json");
  await writeFile(join(release, "package-lock.json"), lockBytes, { flag: "wx" });
  await copyBuiltPackage(root, release, shared, sharedLocation);
  await copyBuiltPackage(root, release, edgeProtocol, edgeProtocolLocation);
  // Exact compiled B closure, not the unrelated legacy Gateway binaries or
  // any per-host enrollment/state. The OS supplies Python, D-Bus and Snap.
  // Only stage the reviewed native observer assets; staging never loads them.
  if (!await readBrowserOnlyNativeGroupArtifact(join(root, browserOnlyNativeGroupArtifactPath))) {
    throw new Error("Untrusted source native group observer bytes");
  }
  for (const file of [...gatewayRuntimeFiles, ...browserOnlyVm2OffEntrypoints.slice(1), ...groupObserverFiles]) {
    await copyOwnedArtifactFile(root, release, file);
  }
  for (const [location, record] of dependencyClosure(lockBytes)) await materializeDependency(root, release, location, record);
  const manifest = await readFixtureManifest(release, sourceCommit);
  await writeFile(join(release, browserOnlyFixtureManifestName), JSON.stringify(manifest) + "\n", { flag: "wx" });
}
