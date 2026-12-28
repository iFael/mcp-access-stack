// Disabled, local launcher contract. Only the authenticated application owns
// this fixed profile. No input comes from the connector, proposal or shell.
import type { ChildProcessByStdio, SpawnOptionsWithStdioTuple } from "node:child_process";
import { posix, win32 } from "node:path";
import type { Readable } from "node:stream";
import type { Selection, PrivateDelivery } from "./FirstOwnerDesktop.mts";
import { privateProcess } from "./FirstOwnerProcess.mts";

type Profile = Readonly<{
  platform: "linux" | "win32"; host: string; port: number; user: string;
  identity: string; knownHosts: string;
}>;
type Start = (binary: string, args: string[], options: SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">) =>
  ChildProcessByStdio<null, Readable, Readable>;

export function sshDelivery(profile: Profile, start: Start, lost: AbortSignal) {
  return fixed(profile,start,lost,"vm1-owner-delivery-v1");
}
export function sshSelection(profile: Profile, start: Start, lost: AbortSignal) {
  return fixed(profile,start,lost,"vm1-owner-selection-v1");
}
function fixed(profile: Profile, start: Start, lost: AbortSignal, command:string) {
  const { platform, host, port, user, identity, knownHosts } = profile;
  const windows = platform === "win32", path = windows ? win32 : posix;
  const local = (file: string) => typeof file === "string" && file.length < 1024 &&
    path.isAbsolute(file) && path.normalize(file) === file && !file.endsWith(path.sep) &&
    (windows ? /^[A-Za-z]:\\[A-Za-z0-9_. \\-]+$/u : /^\/[A-Za-z0-9_. /-]+$/u).test(file);
  if ((!windows && platform !== "linux") || !local(identity) || !local(knownHosts) || identity === knownHosts ||
      (windows && identity.toLowerCase() === knownHosts.toLowerCase()) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof host !== "string" || host.length > 253 || !host.split(".").every(name =>
        /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/u.test(name) && !name.endsWith("-")) ||
      typeof user !== "string" || user === "root" || !/^[a-z_][a-z0-9_-]{0,31}$/u.test(user)) {
    throw Error("Private transport unavailable");
  }
  const binary = windows ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "/usr/bin/ssh";
  const settings = [
    "BatchMode=yes", "IdentitiesOnly=yes", "IdentityFile=none", "PreferredAuthentications=publickey",
    "CanonicalizeHostname=no",
    "PasswordAuthentication=no", "KbdInteractiveAuthentication=no", "HostbasedAuthentication=no",
    "NumberOfPasswordPrompts=0", "StrictHostKeyChecking=yes", "GlobalKnownHostsFile=none",
    'UserKnownHostsFile="' + knownHosts.replaceAll("\\", "/") + '"',
    "VerifyHostKeyDNS=no", "UpdateHostKeys=no", "KnownHostsCommand=none",
    "ClearAllForwardings=yes", "ForwardX11=no", "ForwardAgent=no",
    "ControlMaster=no", "ControlPath=none", "ControlPersist=no", "ProxyCommand=none",
    "PermitLocalCommand=no", "ConnectionAttempts=1", "ConnectTimeout=4",
    "ServerAliveInterval=1", "ServerAliveCountMax=1", "EscapeChar=none", "LogLevel=ERROR",
  ];
  const args = ["-F", "none", "-n", "-T", "-i", identity, "-p", String(port),
    ...settings.flatMap(s => ["-o", s]), "--", user + "@" + host, command];
  return privateProcess(() => start(binary, args, {
    shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: windows ? { SystemRoot: "C:\\Windows" } : { LANG: "C" },
  }), lost);
}


// The separate preselection has no proposal or approval. It stays live
// until the caller closes the session, including after its one record.
export async function readSelection(source: PrivateDelivery, target: Selection) {
  const { lost, input } = source;
  return new Promise<Readonly<{ pin: string; until: number; lost: AbortSignal }>>((resolve, reject) => {
    const stop = () => {
      input.destroy();
      reject(Error("Private transport unavailable"));
    };
    if (lost.aborted || !input.readable || input.readableLength || input.listenerCount("data")) return stop();
    const timer = setTimeout(stop, 5000);
    lost.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        stop();
      },
      { once: true },
    );
    let bytes = Buffer.alloc(0),
      seen = false;
    input.on("data", (chunk: Buffer) => {
      try {
        if (seen || !Buffer.isBuffer(chunk) || bytes.length + chunk.length > 300) return stop();
        bytes = Buffer.concat([bytes, chunk]);
        if (!bytes.includes(10)) return;
        const [role, operation, action, main, pin, until] = JSON.parse(bytes.toString("utf8"));
        const record = JSON.stringify([role, operation, action, main, pin, until]) + "\n";
        if (
          role !== "vm1-seen-v1" ||
          operation !== target.operationId ||
          action !== target.action ||
          main !== target.mainSha ||
          typeof pin !== "string" ||
          !/^[a-f0-9]{64}$/u.test(pin) ||
          pin === "0".repeat(64) ||
          !Number.isSafeInteger(until) ||
          until <= Date.now() ||
          until - Date.now() > 1_800_000 ||
          !bytes.equals(Buffer.from(record))
        )
          return stop();
        seen = true;
        clearTimeout(timer);
        resolve(Object.freeze({ pin, until, lost }));
      } catch {
        stop();
      }
    });
  });
}
