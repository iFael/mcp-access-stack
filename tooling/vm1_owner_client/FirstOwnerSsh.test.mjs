// Node 26 with --permission --allow-fs-read=. --test --test-isolation=none
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { readSelection, sshDelivery, sshSelection } from "./FirstOwnerSsh.mts";

assert(process.permission && !process.permission.has("net") && !process.permission.has("child") &&
  !process.permission.has("fs.write"));

function profile(platform = "win32") {
  const root = platform === "win32" ? "C:\\Users\\Test Owner\\.ssh\\" : "/test/user/.ssh/";
  return { platform, host: "host.invalid", port: 22, user: "synthetic-recipient",
    identity: root + "id_ed25519.pub", knownHosts: root + "known_hosts" };
}

for (const platform of ["win32", "linux"]) {
  test("single private command on " + platform, async () => {
    const owner = new AbortController();
    const target = profile(platform);
    const invoked = [], killed = [];
    const child = new ChildProcess();
    child.stdin = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdio = [null, child.stdout, child.stderr];
    child.kill = signal => { killed.push(signal); return true; };
    const peer = sshDelivery(target, (...args) => { invoked.push(args); return child; }, owner.signal);
    target.host = "other.invalid";
    assert.deepEqual(invoked, []);
    const data = [];
    peer.input.on("data", b => data.push(b.toString()));
    await turn();
    assert.equal(invoked.length, 1);
    const [[bin, args, options]] = invoked;
    const windows = platform === "win32";
    assert.equal(bin, windows ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "/usr/bin/ssh");
    assert.deepEqual(options, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: windows ? { SystemRoot: "C:\\Windows" } : { LANG: "C" } });
    assert.deepEqual(args.slice(0, 8), ["-F", "none", "-n", "-T", "-i", target.identity, "-p", "22"]);
    assert.deepEqual(args.slice(-3), ["--", "synthetic-recipient@host.invalid", "vm1-owner-delivery-v1"]);
    const pairs = args.slice(8, -3);
    assert(pairs.every((s, i) => i % 2 ? !s.startsWith("-") : s === "-o"));
    const policies = pairs.filter((_, i) => i % 2);
    assert.equal(new Set(policies.map(v => v.split("=")[0])).size, policies.length);
    for (const fixed of ["StrictHostKeyChecking=yes", "UserKnownHostsFile=\"" +
      target.knownHosts.replaceAll("\\", "/") + "\"", "GlobalKnownHostsFile=none", "BatchMode=yes",
      "IdentitiesOnly=yes", "IdentityFile=none", "PreferredAuthentications=publickey", "PasswordAuthentication=no",
      "KbdInteractiveAuthentication=no", "UpdateHostKeys=no", "KnownHostsCommand=none", "ClearAllForwardings=yes",
      "ForwardAgent=no", "ForwardX11=no", "ControlMaster=no", "ControlPath=none", "ControlPersist=no",
      "ProxyCommand=none", "PermitLocalCommand=no"]) assert(policies.includes(fixed));
    child.stdout.write("first");
    await turn();
    assert.deepEqual(data, ["first"]);
    owner.abort();
    assert(peer.lost.aborted && peer.input.destroyed);
    assert.deepEqual(killed, ["SIGKILL"]);
  });
}

for (const [name, change] of Object.entries({
  options: { host: "-o" }, command: { user: "name cmd" }, admin: { user: "root" },
  port: { port: 65536 }, path: { identity: "identity" }, UNC: { identity: "\\\\remote\\path" },
  alias: { knownHosts: profile().identity.toUpperCase() }, expansion: { knownHosts: "C:\\%h" },
  injection: { knownHosts: "C:\\a\"\\code" }, parent: { identity: "C:\\a\\..\\b" },
  platform: { platform: "other" },
})) {
  test("refuses " + name + " before launch", () => {
    assert.throws(() => sshDelivery({ ...profile(), ...change }, () => assert.fail(), new AbortController().signal),
      /Private transport unavailable/);
  });
}

for (const platform of ["linux", "win32"])
  for (const fault of ["close", "duplicate", "expired", "target", "extra", "wrong-role", "wrong-pin"]) {
    test("private preselection " + platform + " " + fault, async () => {
      const owner = new AbortController(),
        target = profile(platform);
      const child = new ChildProcess();
      child.stdin = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdio = [null, child.stdout, child.stderr];
      child.kill = () => true;
      const source = sshSelection(
        target,
        (binary, args, options) => {
          assert.equal(args.at(-1), "vm1-owner-selection-v1");
          assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
          return child;
        },
        owner.signal,
      );
      const expected = { operationId: "test", action: "activate", mainSha: "c".repeat(40) };
      const pin = "1".repeat(64),
        until = Date.now() + 50_000;
      const promise = readSelection(source, expected);
      await turn();
      const line =
        JSON.stringify([
          fault === "wrong-role" ? "first-v2" : "vm1-seen-v1",
          fault === "target" ? "other" : "test",
          "activate",
          expected.mainSha,
          fault === "wrong-pin" ? "0".repeat(64) : pin,
          fault === "expired" ? Date.now() - 1 : until,
        ]) + "\n";
      child.stdout.write(line.slice(0, 10));
      child.stdout.write(line.slice(10) + (fault === "extra" ? "x" : ""));
      if (["close", "duplicate"].includes(fault)) {
        const selection = await promise;
        assert.equal(selection.pin, pin);
        assert.equal(selection.until, until);
        assert(!selection.lost.aborted);
        if (fault === "duplicate") child.stdout.write(line);
        else owner.abort();
        await turn();
        assert(selection.lost.aborted);
      } else await assert.rejects(promise, /Private transport unavailable/);
      owner.abort();
    });
  }
