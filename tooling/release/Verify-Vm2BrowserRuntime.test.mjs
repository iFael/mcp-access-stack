import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { hashTree } from "./Verify-CampaignRunnerLinux.mjs";

const name = "mcp-v3-vm2-browser-runtime-manifest.json";
const sourceCommit = "b".repeat(40);
const ciRunId = "123";
const digest = createHash("sha256").update("{}").digest("hex");
const entries = [
  "runtime/node", "runtime/LICENSE", "runtime/native-libs/packages.v1.tsv",
  "services/browser-worker/package.json", "services/browser-worker/dist/server.js",
  "services/browser-worker/dist/browser-only-inherited-server.js",
  "services/mcp-gateway/package.json",
  "services/mcp-gateway/dist/browser/browser-only-installed-worker.js",
  "services/mcp-gateway/dist/browser/browser-only-inherited-worker-frame-source.js",
  "services/mcp-gateway/dist/browser/browser-only-worker-frame-client.js",
  "node_modules/@vs-code-gpt/shared/package.json", "node_modules/@vs-code-gpt/shared/dist/index.js",
  "node_modules/playwright/package.json", "node_modules/playwright-core/package.json",
  "node_modules/playwright-core/.local-browsers/chromium-1234/chrome-linux64/chrome",
];

test("checks exact VM2 package inventory, source and the full executable browser", async t => {
  const root = await mkdtemp(join(tmpdir(), "vm2-package-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of entries) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{}", { mode: path === "runtime/node" || path.endsWith("/chrome") ? 0o755 : 0o644 });
  }
  const manifest = {
    schemaVersion: 1, format: "mcp-v3-vm2-browser-runtime", target: "auxiliary", activation: "off",
    platform: "ubuntu-24.04-amd64", sourceCommit, ciRunId, lockSha256: digest,
    nodeVersion: "v26.10.0", playwrightVersion: "1.62.0-alpha-2026-06-29", chromiumRevision: "1234",
    ubuntuBase: [{ path: "/usr/lib/x86_64-linux-gnu/libc.so.6", package: "libc6:amd64", version: "2.39-0ubuntu8.7", sha256: digest }],
    files: await hashTree(root, { ignoreManifest: false }),
  };
  async function writeManifest() { await writeFile(join(root, name), JSON.stringify(manifest)); }
  await writeManifest();
  const { verifyVm2BrowserDirectory } = await import("./Verify-Vm2BrowserRuntime.mjs");
  assert.equal((await verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId })).files, entries.length);
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit: "a".repeat(40), ciRunId }), /MANIFEST/);
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId: "124" }), /MANIFEST/);
  const originalPath = manifest.ubuntuBase[0].path;
  manifest.ubuntuBase[0].path = "/usr/local/lib/libc.so.6";
  await writeManifest();
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }), /UBUNTU_BASE/);
  manifest.ubuntuBase[0].path = originalPath;
  await writeManifest();
  const browser = join(root, entries.at(-1));
  await chmod(browser, 0o644);
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }), /EXECUTABLE/);
  await chmod(browser, 0o755);
  await writeFile(browser, "changed");
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }), /INVENTORY/);
  await writeFile(browser, "{}");
  await rm(browser);
  await symlink(join(root, "runtime/node"), browser);
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }), /SYMLINK/);
  await rm(browser);
  await writeFile(browser, "{}", { mode: 0o755 });
  await writeFile(join(root, "node_modules/playwright/credentials.json"), "{}");
  manifest.files = (await hashTree(root, { ignoreManifest: false })).filter(record => record.path !== name);
  await writeManifest();
  await assert.rejects(verifyVm2BrowserDirectory(root, { sourceCommit, ciRunId }), /PATH/);
});

test("fills DejaVu documentation aliases only from the matching package tree", async t => {
  const root = await mkdtemp(join(tmpdir(), "vm2-font-docs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, "native");
  const core = join(native, "usr/share/doc/fonts-dejavu-core");
  const monoArchiveTree = join(root, "mono-archive");
  const mono = join(monoArchiveTree, "usr/share/doc/fonts-dejavu-mono");
  const library = join(native, "usr/lib/x86_64-linux-gnu");
  const flat = join(root, "flat");
  for (const path of [core, mono, library]) await mkdir(path, { recursive: true });
  await writeFile(join(core, "copyright"), "core license");
  await writeFile(join(mono, "copyright"), "mono license");
  for (const name of ["AUTHORS", "BUGS", "README.md", "changelog.Debian.gz", "langcover.txt.gz", "status.txt.gz", "unicover.txt.gz"]) {
    await symlink("../fonts-dejavu-mono/" + name, join(core, name));
    await writeFile(join(mono, name), "upstream " + name);
  }
  await writeFile(join(library, "libfixture.so.1.0"), "native library");
  await symlink("libfixture.so.1.0", join(library, "libfixture.so.1"));
  const { copyVm2NativePayload } = await import("./Build-Vm2BrowserRuntime.mjs");
  await copyVm2NativePayload(native, monoArchiveTree, flat);
  assert.equal(await readFile(join(flat, "usr/share/doc/fonts-dejavu-core/README.md"), "utf8"), "upstream README.md");
  assert.equal(await readFile(join(flat, "usr/share/doc/fonts-dejavu-core/AUTHORS"), "utf8"), "upstream AUTHORS");
  assert.equal(await readFile(join(flat, "usr/share/doc/fonts-dejavu-core/copyright"), "utf8"), "core license");
  assert.equal(await readFile(join(flat, "usr/share/doc/fonts-dejavu-mono/copyright"), "utf8"), "mono license");
  assert.equal(await readFile(join(flat, "usr/lib/x86_64-linux-gnu/libfixture.so.1"), "utf8"), "native library");
  await rm(join(native, "usr/share/doc/fonts-dejavu-mono"), { recursive: true });
  await symlink("missing-library", join(library, "libbad.so.1"));
  await assert.rejects(copyVm2NativePayload(native, monoArchiveTree, join(root, "bad-library")), { code: "ENOENT" });
  await rm(join(native, "usr/share/doc/fonts-dejavu-mono"), { recursive: true });
  await rm(join(mono, "copyright"));
  await assert.rejects(copyVm2NativePayload(native, monoArchiveTree, join(root, "bad-copyright")), { code: "ENOENT" });
});
