const diagnosticMode =
  /^(?:--(?:detectOpenHandles|detect-open-handles|logHeapUsage|log-heap-usage|maxWorkers|max-workers|workerIdleMemoryLimit|worker-idle-memory-limit|watch|watchAll|watch-all|runInBand(?==))(?:=|$)|-w(?:[=0-9]|$))/u;
const serialFlag = (arg) => arg === "--runInBand" || arg === "-i";
// Jest also takes a boolean's value from the next argument.
const booleanValue = (arg) => arg === "true" || arg === "false";

// A single long-lived Jest VM accumulates heap across suites and can exhaust
// Node's default heap even on large hosts. Keep serial execution but let Jest
// recycle its one worker, sooner on small execution nodes.
// Explicit diagnostic runs keep their original in-band semantics.
export function buildJestArgs(args, memoryLimit) {
  // Jest reads everything after the first "--" as test paths, never as options.
  const separator = args.indexOf("--");
  const end = separator === -1 ? args.length : separator;
  const options = args.slice(0, end);
  const last = options.findLastIndex(serialFlag);
  if (last === -1 || options[last + 1] === "false" || options.some((arg) => diagnosticMode.test(arg))) return args;
  const workerIdleMemoryLimit = memoryLimit <= 2 * 1024 ** 3 ? "256MB" : "1GB";
  return [
    "--maxWorkers=1",
    `--workerIdleMemoryLimit=${workerIdleMemoryLimit}`,
    // Replaced in place: removing the flag would let a preceding list option
    // such as --selectProjects absorb the filter that follows it.
    ...options.flatMap((arg, index) => {
      if (serialFlag(arg)) return ["--runInBand=false"];
      return booleanValue(arg) && serialFlag(options[index - 1]) ? [] : [arg];
    }),
    ...args.slice(end),
  ];
}
