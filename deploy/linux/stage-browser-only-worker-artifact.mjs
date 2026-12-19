import { cp, mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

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
export async function stageBrowserOnlyWorkerArtifact(root, release, { includeGateway = false } = {}) {
  const shared = "packages/mcp-core";
  await copyBuiltPackage(root, release, "services/browser-worker");
  if (includeGateway) await copyBuiltPackage(root, release, "services/mcp-gateway");
  await copyBuiltPackage(root, release, shared);
  await linkDependency(release, "@vs-code-gpt/shared", join(release, shared));
  for (const dep of ["zod", "playwright", "@modelcontextprotocol/sdk"]) {
    await linkDependency(release, dep, join(root, "node_modules", dep));
  }
}
