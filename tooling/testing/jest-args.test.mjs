import assert from "node:assert/strict";
import test from "node:test";
import { buildJestArgs } from "./jest-args.mjs";

const gib = 1024 ** 3;
const serial = ["--maxWorkers=1", "--workerIdleMemoryLimit=1GB"];
const off = "--runInBand=false";

test("a serial flag becomes one recycled worker, in place", () => {
  for (const flag of ["--runInBand", "-i"]) {
    assert.deepEqual(buildJestArgs(["--config", "a", flag], 8 * gib), [...serial, "--config", "a", off]);
  }
  assert.deepEqual(buildJestArgs(["-i"], 2 * gib), ["--maxWorkers=1", "--workerIdleMemoryLimit=256MB", off]);
});

test("positional filters stay where they were", () => {
  assert.deepEqual(
    buildJestArgs(["--selectProjects", "unit", "--runInBand", "foo"], 8 * gib),
    [...serial, "--selectProjects", "unit", off, "foo"],
  );
});

test("everything from the first separator is preserved", () => {
  for (const tail of [["--"], ["--", "-i"], ["--", "--runInBand", "foo"], ["--", "--", "-i"]]) {
    assert.deepEqual(buildJestArgs(["-i", ...tail], 8 * gib), [...serial, off, ...tail]);
  }
});

test("flags after the separator change nothing", () => {
  for (const args of [["--", "-i"], ["--", "--runInBand"], ["--config", "a", "--", "-i"]]) {
    assert.deepEqual(buildJestArgs(args, 8 * gib), args);
  }
  assert.deepEqual(
    buildJestArgs(["-i", "--", "--watch"], 8 * gib),
    [...serial, off, "--", "--watch"],
  );
});

test("explicit modes keep the original arguments", () => {
  for (const mode of ["--watch", "-w=2", "--maxWorkers=4", "--detectOpenHandles", "--logHeapUsage", "--runInBand=true"]) {
    const args = ["--runInBand", mode];
    assert.deepEqual(buildJestArgs(args, 8 * gib), args);
  }
});

test("a separate boolean value belongs to the serial flag", () => {
  for (const flag of ["--runInBand", "-i"]) {
    const args = [flag, "false", "foo"];
    assert.deepEqual(buildJestArgs(args, 8 * gib), args);
    assert.deepEqual(buildJestArgs([flag, "true", "foo"], 8 * gib), [...serial, off, "foo"]);
  }
});

test("an attached worker count is an explicit mode", () => {
  for (const workers of ["-w2", "-w50%", "-w"]) {
    const args = ["--runInBand", workers];
    assert.deepEqual(buildJestArgs(args, 8 * gib), args);
  }
});
