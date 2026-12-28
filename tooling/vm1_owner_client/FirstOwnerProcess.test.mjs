// Run with Node 26 from the repository root, without network, subprocesses or writes.
// node --permission --allow-fs-read=. --test --test-isolation=none tooling/vm1_owner_client/FirstOwnerProcess.test.mjs
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { privateProcess } from "./FirstOwnerProcess.mts";

assert(process.permission && !process.permission.has("net") && !process.permission.has("child") &&
  !process.permission.has("fs.write"));

function fixture(mode) {
  const withdrawal = new AbortController();
  const transport = new ChildProcess();
  transport.stdin = null;
  transport.stdout = new PassThrough();
  transport.stderr = new PassThrough();
  transport.stdio = [null, transport.stdout, transport.stderr];
  const starts = [], kills = [], chunks = [];
  transport.kill = signal => { kills.push(signal); return true; };
  const delivery = privateProcess(() => {
    starts.push(1);
    if (mode === "failed") throw Error("no process");
    if (mode === "interrupted") withdrawal.abort();
    return transport;
  }, withdrawal.signal);
  assert.deepEqual(starts, []);
  assert.equal(Object.getPrototypeOf(delivery.input), Readable.prototype);
  assert(!("write" in delivery.input) && !("fd" in delivery.input));
  return { withdrawal, transport, starts, kills, chunks, delivery };
}

for (const mode of ["withdrawn", "cancelled", "failed", "interrupted", "stdin", "other input", "shared", "extra fd", "queued",
  "stderr", "eof", "oversized", "error", "exit", "lost", "destroy"]) {
  test("private transport closes on " + mode, async () => {
    const { withdrawal, transport, starts, kills, chunks, delivery } = fixture(mode);
    const { input, lost } = delivery;
    if (mode === "withdrawn") withdrawal.abort();
    if (mode === "cancelled") input.destroy();
    if (mode === "stdin") transport.stdin = new PassThrough();
    if (mode === "other input") transport.stdio[0] = new PassThrough();
    if (mode === "shared") transport.stdout.on("data", () => {});
    if (mode === "extra fd") transport.stdio.push(new PassThrough());
    if (mode === "queued") transport.stdout.write("unclaimed");
    input.on("data", chunk => chunks.push(chunk.toString()));
    await turn();
    if (mode === "stderr") transport.stderr.write("rejected");
    if (mode === "eof") transport.stdout.end();
    if (mode === "oversized") transport.stdout.write(Buffer.alloc(393));
    if (mode === "error") transport.emit("error", Error("local transport failed"));
    if (["exit", "lost", "destroy"].includes(mode)) {
      transport.stdout.write("one");
      transport.stdout.write(" record\n");
      await turn();
      assert.deepEqual(chunks, ["one", " record\n"]);
      assert(!lost.aborted);
      if (mode === "exit") {
        // A duplicated descriptor can keep stdout open after process death.
        assert(!transport.stdout.readableEnded);
        transport.exitCode = 0;
        transport.emit("exit", 0, null);
        assert(lost.aborted);
      }
      if (mode === "lost") withdrawal.abort();
      if (mode === "destroy") input.destroy();
    } else assert.deepEqual(chunks, []);
    await turn();
    assert(lost.aborted && input.destroyed);
    assert.equal(starts.length, ["withdrawn", "cancelled"].includes(mode) ? 0 : 1);
    assert.deepEqual(kills, ["withdrawn", "cancelled", "failed", "exit"].includes(mode) ? [] : ["SIGKILL"]);
  });
}
