import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { totalmem } from "node:os";

const require = createRequire(import.meta.url);
const jestPackageJson = require.resolve("jest/package.json");
const jestBin = path.join(path.dirname(jestPackageJson), "bin", "jest.js");
// A single long-lived Jest VM accumulates heap across suites and can exhaust
// Node's default heap even on large hosts. Keep serial execution but let Jest
// recycle its one worker, sooner on small execution nodes.
// Explicit diagnostic runs keep their original in-band semantics.
const args = process.argv.slice(2);
const memoryLimit = Math.min(totalmem(), process.constrainedMemory() || Infinity);
const serial = args.includes("--runInBand") || args.includes("-i");
const explicitMode = args.some((arg) =>
  /^(?:--(?:detectOpenHandles|detect-open-handles|logHeapUsage|log-heap-usage|maxWorkers|max-workers|workerIdleMemoryLimit|worker-idle-memory-limit|watch|watchAll|watch-all|runInBand=)|-w)(?:=|$)/u.test(arg),
);
const workerIdleMemoryLimit = memoryLimit <= 2 * 1024 ** 3 ? "256MB" : "1GB";
// The serial flags lead: after a "--" separator Jest reads them as test paths.
const jestArgs = serial && !explicitMode
  ? ["--maxWorkers=1", `--workerIdleMemoryLimit=${workerIdleMemoryLimit}`,
      ...args.filter((arg) => arg !== "--runInBand" && arg !== "-i")]
  : args;

const result = spawnSync(
  process.execPath,
  [
    "--experimental-strip-types",
    "--experimental-vm-modules",
    jestBin,
    ...jestArgs,
  ],
  {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  },
);

if (result.error !== undefined) {
  throw result.error;
}

process.exitCode = result.status ?? 1;
