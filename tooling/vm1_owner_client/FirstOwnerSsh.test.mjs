// Node 26 with --permission --allow-fs-read=. --test --test-isolation=none
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { sshDelivery } from "./FirstOwnerSsh.mts";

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
