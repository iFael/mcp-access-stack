import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hashTree } from "./Verify-CampaignRunnerLinux.mjs";

export const VM2_MANIFEST_NAME = "mcp-v3-vm2-browser-runtime-manifest.json";
export const VM2_GATEWAY_MODULES = Object.freeze([
  "browser-only-installed-worker.js",
  "browser-only-inherited-worker-frame-source.js",
  "browser-only-worker-frame-client.js",
]);
const gatewayFiles = new Set([
  "services/mcp-gateway/package.json",
  ...VM2_GATEWAY_MODULES.map(name => "services/mcp-gateway/dist/browser/" + name),
]);
const exactFiles = [
  "runtime/node", "runtime/LICENSE", "runtime/native-libs/packages.v1.tsv",
  "services/browser-worker/package.json", "services/browser-worker/dist/server.js",
  "services/browser-worker/dist/browser-only-inherited-server.js",
  ...gatewayFiles,
  "node_modules/@vs-code-gpt/shared/package.json", "node_modules/@vs-code-gpt/shared/dist/index.js",
  "node_modules/playwright/package.json", "node_modules/playwright-core/package.json",
];
const COMMIT = /^[0-9a-f]{40}$/u;
const RUN_ID = /^[1-9][0-9]{0,15}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const REVISION = /^[1-9][0-9]{2,8}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u;
const manifestKeys = "activation,chromiumRevision,ciRunId,files,format,lockSha256,nodeVersion,platform,playwrightVersion,schemaVersion,sourceCommit,target,ubuntuBase";

export const ubuntuLibraryPath = /^\/(?:usr\/)?lib(?:64|\/x86_64-linux-gnu)\/(?:[A-Za-z0-9_.+-]+\/)*[A-Za-z0-9_.+-]+$/u;
export const ubuntuPackageName = /^[a-z0-9][a-z0-9+.-]*(?::amd64|:all)?$/u;
const credentialFile = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.docker|credentials?|secrets?|service-account)(?:\.json)?(?:\/|$)|(?:^|\/)(?:Cookies|Login Data|Local State|Web Data)(?:-|$)|\.(?:key|pem|p12|pfx|jks|kdbx)$/iu;
function validUbuntuBase(entries) {
  return Array.isArray(entries) && entries.length > 0 && entries.length <= 200 &&
    entries.every((item, index) => item && Object.keys(item).sort().join(",") === "package,path,sha256,version" &&
      typeof item.path === "string" && ubuntuLibraryPath.test(item.path) && !item.path.split("/").some(x => x === "." || x === "..") &&
      typeof item.package === "string" && ubuntuPackageName.test(item.package) &&
      typeof item.version === "string" && /^[A-Za-z0-9.+:~_-]+$/u.test(item.version) &&
      typeof item.sha256 === "string" && HASH.test(item.sha256) &&
      (index === 0 || entries[index - 1].path < item.path));
}

export function vm2ChromiumPath(files, revision) {
  const fullBrowser = "node_modules/playwright-core/.local-browsers/chromium-" + revision + "/";
  const matches = files.filter(({ path }) =>
    path === fullBrowser + "chrome-linux64/chrome" || path === fullBrowser + "chrome-linux/chrome");
  if (matches.length !== 1) throw new Error("VM2_ARTIFACT_EXECUTABLE");
  return matches[0].path;
}

function allowedFile(path) {
  if (typeof path !== "string" || credentialFile.test(path) || path.includes("\\") || /[\x00-\x1f\x7f]/u.test(path) ||
      path.split("/").some(part => !part || part === "." || part === ".." ||
        part === ".git" || part === ".npmrc" || part === ".env" || part.startsWith(".env."))) return false;
  return exactFiles.includes(path) ||
    path.startsWith("runtime/native-libs/") ||
    path.startsWith("services/browser-worker/dist/") ||
    path.startsWith("node_modules/");
}

export async function vm2RuntimeInventory(root) {
  return (await hashTree(root, { ignoreManifest: false })).filter(entry => entry.path !== VM2_MANIFEST_NAME);
}

/** Verifies an extracted, private candidate directory before any execution.
 * The archive digest and its trusted CI run are a separate external pin. */
export async function verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }) {
  if (!COMMIT.test(sourceCommit ?? "") || !RUN_ID.test(ciRunId ?? "")) throw new Error("VM2_ARTIFACT_MANIFEST");
  const manifestFile = join(root, VM2_MANIFEST_NAME);
  if (!(await lstat(root)).isDirectory() || !(await lstat(manifestFile)).isFile()) {
    throw new Error("VM2_ARTIFACT_MANIFEST");
  }
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  if (!manifest || Object.keys(manifest).sort().join(",") !== manifestKeys ||
      manifest.schemaVersion !== 1 || manifest.format !== "mcp-v3-vm2-browser-runtime" ||
      manifest.target !== "auxiliary" || manifest.activation !== "off" ||
      manifest.platform !== "ubuntu-24.04-amd64" || manifest.sourceCommit !== sourceCommit ||
      manifest.ciRunId !== ciRunId || !HASH.test(manifest.lockSha256 ?? "") ||
      manifest.nodeVersion !== "v26.10.0" || !VERSION.test(manifest.playwrightVersion ?? "") ||
      !REVISION.test(manifest.chromiumRevision ?? "") || !Array.isArray(manifest.files)) {
    throw new Error("VM2_ARTIFACT_MANIFEST");
  }
  if (!validUbuntuBase(manifest.ubuntuBase)) throw new Error("VM2_ARTIFACT_UBUNTU_BASE");
  const observed = await vm2RuntimeInventory(root);
  const expected = new Map();
  for (const record of manifest.files) {
    if (!record || Object.keys(record).sort().join(",") !== "path,sha256" ||
        !HASH.test(record.sha256 ?? "") || !allowedFile(record.path) || expected.has(record.path)) {
      throw new Error("VM2_ARTIFACT_PATH_OR_FILE");
    }
    expected.set(record.path, record.sha256);
  }
  if (observed.length !== expected.size || observed.some(record => expected.get(record.path) !== record.sha256) ||
      exactFiles.some(path => !expected.has(path))) throw new Error("VM2_ARTIFACT_INVENTORY");
  const browserPath = vm2ChromiumPath(observed, manifest.chromiumRevision);
  for (const path of ["runtime/node", browserPath]) {
    if (((await lstat(join(root, path))).mode & 0o111) === 0) throw new Error("VM2_ARTIFACT_EXECUTABLE");
  }
  return { sourceCommit, ciRunId, files: observed.length, browserPath, ubuntuBase: manifest.ubuntuBase };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root, sourceCommit, ciRunId] = process.argv.slice(2);
  try {
    if (!root || process.argv.length !== 5) throw new Error("VM2_ARTIFACT_USAGE");
    console.log(JSON.stringify({ status: "verified", ...await verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }) }));
  } catch (error) {
    process.stderr.write("VM2_ARTIFACT_VERIFY_FAILED: " + (error.code ?? error.message) + "\n");
    process.exitCode = 1;
  }
}
