import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const browserOnlyFixtureManifestName = "browser-only-worker-fixture-manifest.json";
const sourceCommitPattern = /^[0-9a-f]{40}(?![\s\S])/u;
const fixturePackages = ["packages/mcp-core", "services/browser-worker", "services/mcp-gateway"];
const requiredEntrypoints = [
  "packages/mcp-core/dist/index.js",
  "services/browser-worker/dist/server.js",
  "services/browser-worker/dist/browser-only-inherited-server.js",
  "services/mcp-gateway/dist/browser/browser-only-installed-worker.js",
];

async function readOwnedFile(release, relative) {
  const file = join(release, relative);
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) {
    throw new Error("Fixture file is not a regular file under the staged root");
  }
  return readFile(file);
}

async function readFixtureManifest(release, sourceCommit) {
  if (!sourceCommitPattern.test(sourceCommit)) throw new Error("Missing exact fixture source commit");
  release = await realpath(release);
  const files = {};
  const addFile = async relative => {
    const bytes = await readOwnedFile(release, relative);
    files[relative] = createHash("sha256").update(bytes).digest("hex");
  };
  const addDirectory = async relative => {
    const directory = join(release, relative);
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw new Error("Fixture dist is not a directory under the staged root");
    }
    for (const entry of (await readdir(directory, { withFileTypes: true }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = relative + "/" + entry.name;
      if (entry.isDirectory()) await addDirectory(name);
      else await addFile(name);
    }
  };
  for (const pkg of fixturePackages) {
    await addFile(pkg + "/package.json");
    await addDirectory(pkg + "/dist");
  }
  if (requiredEntrypoints.some(path => !Object.hasOwn(files, path))) throw new Error("Fixture entrypoint missing");
  const { version: workerVersion } = JSON.parse(await readOwnedFile(release, "services/browser-worker/package.json"));
  if (typeof workerVersion !== "string" || !workerVersion.length) throw new Error("Missing fixture worker version");
  return { schemaVersion: 1, kind: "browser-only-worker-ci-fixture", sourceCommit, workerVersion, files };
}

/** CI preparation only. Cross-check identity and the exact copied file set
 * before test startup. This local manifest is not a signature or an installer;
 * the host-linked npm/Chromium dependencies are outside its inventory. */
export async function verifyBrowserOnlyWorkerFixture(release, { sourceCommit, workerVersion }) {
  try {
    release = await realpath(release);
    const manifest = JSON.parse(await readOwnedFile(release, browserOnlyFixtureManifestName));
    if (manifest?.sourceCommit !== sourceCommit || manifest.workerVersion !== workerVersion) return false;
    const actual = await readFixtureManifest(release, sourceCommit);
    return actual.workerVersion === workerVersion && JSON.stringify(manifest) === JSON.stringify(actual);
  } catch {
    return false;
  }
}

async function copyBuiltPackage(root, release, relative) {
  const source = join(root, relative);
  const staged = join(release, relative);
  await mkdir(staged, { recursive: true });
  await cp(join(source, "package.json"), join(staged, "package.json"));
  await cp(join(source, "dist"), join(staged, "dist"), { recursive: true });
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
  const shared = "packages/mcp-core";
  await copyBuiltPackage(root, release, "services/browser-worker");
  if (includeGateway) await copyBuiltPackage(root, release, "services/mcp-gateway");
  await copyBuiltPackage(root, release, shared);
  await linkDependency(release, "@vs-code-gpt/shared", join(release, shared));
  for (const dep of ["zod", "playwright", "@modelcontextprotocol/sdk"]) {
    await linkDependency(release, dep, join(root, "node_modules", dep));
  }
  if (sourceCommit !== undefined) {
    const manifest = await readFixtureManifest(release, sourceCommit);
    await writeFile(join(release, browserOnlyFixtureManifestName), JSON.stringify(manifest) + "\n", { flag: "wx" });
  }
}
