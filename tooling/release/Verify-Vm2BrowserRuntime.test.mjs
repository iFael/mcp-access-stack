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

test("repairs only exact grouped Ubuntu documentation links and blocks an unsafe native payload", async t => {
  const root = await mkdtemp(join(tmpdir(), "vm2-native-docs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, "native");
  const dst = pkg => join(native, "usr/share/doc", pkg);
  const docs = pkg => join(root, pkg, "usr/share/doc", pkg);
  const library = join(native, "usr/lib/x86_64-linux-gnu");
  const flat = join(root, "flat");
  const version = "2.37-8";
  for (const path of [dst("fonts-dejavu-core"), dst("libgbm1"), docs("fonts-dejavu-mono"), docs("mesa-docs"), library]) {
    await mkdir(path, { recursive: true });
  }
  const core = { name: "fonts-dejavu-core", version, arch: "all", sha256: digest };
  const mesa = { name: "libgbm1", version: "25.2.8-0ubuntu0.24.04.5", arch: "amd64", sha256: digest };
  await writeFile(join(native, "packages.v1.tsv"), [core, mesa].map(p =>
    [p.name, p.version, p.arch, p.sha256].join("\t")).join("\n") + "\n");
  for (const [owner, provider, names] of [
    [core.name, "fonts-dejavu-mono", ["copyright", "AUTHORS", "README.md"]],
    [mesa.name, "mesa-docs", ["changelog.Debian.gz"]],
  ]) {
    for (const name of names) {
      await symlink("../" + provider + "/" + name, join(dst(owner), name));
      await writeFile(join(docs(provider), name), "upstream " + name);
    }
    await writeFile(join(docs(provider), "copyright"), provider + " license");
  }
  await writeFile(join(dst(mesa.name), "copyright"), "libgbm1 license");
  await writeFile(join(library, "libfixture.so.1.0"), "native library");
  await symlink("libfixture.so.1.0", join(library, "libfixture.so.1"));

  const { copyVm2NativePayload, proveVm2DocSource } = await import("./Build-Vm2BrowserRuntime.mjs");
  const records = new Map([
    [core.name, { ...core, source: "fonts-dejavu", sourceVersion: core.version }],
    ["fonts-dejavu-mono", { ...core, name: "fonts-dejavu-mono", source: "fonts-dejavu", sourceVersion: core.version }],
    [mesa.name, { ...mesa, source: "mesa", sourceVersion: mesa.version }],
    ["mesa-docs", { ...mesa, name: "mesa-docs", arch: "all", source: "mesa", sourceVersion: mesa.version }],
  ]);
  const receive = [];
  const acquire = (group) => {
    const identity = proveVm2DocSource(group, (name) => records.get(name));
    receive.push(identity.name);
    return { ...identity, tree: join(root, identity.name) };
  };
  await copyVm2NativePayload(native, flat, acquire);
  assert.deepEqual(receive.sort(), ["fonts-dejavu-mono", "mesa-docs"]);
  assert.equal(await readFile(join(flat, "usr/share/doc/fonts-dejavu-core/copyright"), "utf8"), "fonts-dejavu-mono license");
  assert.equal(await readFile(join(flat, "usr/share/doc/fonts-dejavu-core/AUTHORS"), "utf8"), "upstream AUTHORS");
  assert.equal(await readFile(join(flat, "usr/share/doc/libgbm1/changelog.Debian.gz"), "utf8"), "upstream changelog.Debian.gz");
  assert.equal(await readFile(join(flat, "usr/lib/x86_64-linux-gnu/libfixture.so.1"), "utf8"), "native library");
  assert.match(await readFile(join(flat, "documentation-packages.v1.tsv"), "utf8"), /mesa-docs/);

  for (const name of receive) await rm(dst(name), { recursive: true });
  await rm(join(native, "documentation-packages.v1.tsv"));
  const coreProvider = records.get("fonts-dejavu-mono");
  records.set("fonts-dejavu-mono", { ...coreProvider, source: "different-source" });
  await rm(join(docs("mesa-docs"), "copyright"));
  await symlink("missing-library", join(library, "libbad.so.1"));
  await symlink("../libescape.so", join(native, "libescape.so"));
  await assert.rejects(copyVm2NativePayload(native, join(root, "invalid"), acquire), error =>
    /libbad\.so\.1/.test(error.message) && /libescape\.so/.test(error.message) &&
    /fonts-dejavu-mono: .*SOURCE/.test(error.message) && /mesa-docs: .*copyright/.test(error.message));
});
