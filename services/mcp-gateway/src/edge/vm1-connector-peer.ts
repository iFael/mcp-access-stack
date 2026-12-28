/** Disabled Linux binding for the existing connector. No CLI, service or new network port. */
import { lstatSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { ownerSilenceMs } from "@mcp-access-stack/edge-protocol/vm1-owner-transport";
import { createVm1OwnerPort, type Vm1OwnerPort } from "./vm1-owner-port.js";

const directory = "/run/mcp-vm1-owner-transport";
const file = "active.sock";
const unavailable = () => new Error("Local observation unavailable");
function requirePeer(ok: unknown): asserts ok {
  if (!ok) throw unavailable();
}

function visibleRoot(id: number, kind: "uid" | "gid") {
  const read = (name: string) => readFileSync(name, "utf8").trim().replace(/\s+/g, " ");
  const map = read("/proc/self/" + kind + "_map");
  if (map === "0 0 4294967295") return 0n;
  // A user unit with filesystem isolation may map only its own identity.
  // Overflow IDs alone do not identify root. Trust only the protected
  // hierarchy also checked in the initial namespace by the supervisor.
  requirePeer(map === [id, id, 1].join(" ") && read("/proc/sys/kernel/overflow" + kind) === "65534");
  return 65534n;
}

function hierarchy() {
  requirePeer(process.platform === "linux" && process.geteuid && process.getegid);
  const uid = process.geteuid(),
    gid = process.getegid();
  requirePeer(uid > 0 && gid > 0 && uid !== 65534 && gid !== 65534);
  const admin = visibleRoot(uid, "uid"),
    group = visibleRoot(gid, "gid");
  const parent = lstatSync("/run", { bigint: true });
  requirePeer(
    parent.isDirectory() &&
      parent.uid === admin &&
      parent.gid === group &&
      (parent.mode & 0o7777n) === 0o755n,
  );
  const base = lstatSync(directory, { bigint: true });
  requirePeer(
    base.isDirectory() &&
      base.uid === admin &&
      base.gid === BigInt(gid) &&
      base.dev === parent.dev &&
      base.nlink === 2n &&
      (base.mode & 0o7777n) === 0o750n,
  );
  return { parent, base };
}

// The caller owns the already connected private stream. Read only a
// canonical pin and deadline. No arbitrary path, FD, request or credential.
export function receiveOwnerOffer(peer: Socket, port: ReturnType<typeof createVm1OwnerPort>) {
  let partial = Buffer.alloc(0);
  const until = performance.now() + ownerSilenceMs;
  const close = () => {
    peer.destroy();
  };
  const timer = setTimeout(close, ownerSilenceMs);
  const clear = () => clearTimeout(timer);
  function read(chunk: Buffer) {
    try {
      requirePeer(
        performance.now() < until &&
          Buffer.isBuffer(chunk) &&
          chunk.length &&
          partial.length + chunk.length <= 256,
      );
      partial = Buffer.concat([partial, chunk]);
      const end = partial.indexOf(10);
      if (end < 0) return;
      requirePeer(end === partial.length - 1);
      const { scopeSha256, expiresAt } = JSON.parse(partial.toString("utf8"));
      const request = { kind: "vm1-first-arm-v1", scopeSha256, expiresAt };
      requirePeer(partial.equals(Buffer.from(JSON.stringify(request) + "\n")));
      clear();
      peer.off("data", read);
      port.serve(peer, scopeSha256, expiresAt);
    } catch {
      close();
    }
  }
  peer.once("error", close).once("end", close).once("close", clear).on("data", read);
}

// Attach only to a negotiated connector. An absent directory disables the
// observation for that generation without affecting ordinary MCP calls.
export function createVm1ConnectorObservation(): Vm1OwnerPort {
  const port = createVm1OwnerPort();
  return watchOwnerPort(port, (peer) => receiveOwnerOffer(peer, port));
}

export function watchOwnerPort(port: Vm1OwnerPort, receive: (peer: Socket) => void): Vm1OwnerPort {
  const attempted = new Set<string>();
  let disconnect: (() => void) | undefined;
  return {
    bind(identity, send, live) {
      disconnect?.();
      const link = port.bind(identity, send, live);
      let watcher: FSWatcher | undefined;
      let peer: Socket | undefined;
      let closed = false;
      function close() {
        if (closed) return;
        closed = true;
        watcher?.close();
        peer?.destroy();
        link.close();
      }
      disconnect = close;
      try {
        const original = hierarchy();
        const inspect = () => {
          if (closed || peer) return;
          try {
            const { parent, base } = hierarchy();
            requirePeer(
              live() &&
                parent.dev === original.parent.dev &&
                parent.ino === original.parent.ino &&
                base.ino === original.base.ino &&
                base.uid === original.base.uid &&
                base.gid === original.base.gid,
            );
            const path = directory + "/" + file;
            const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
            if (!info) return;
            requirePeer(
              info.isSocket() &&
                info.uid === base.uid &&
                info.gid === base.gid &&
                info.dev === base.dev &&
                info.nlink === 1n &&
                (info.mode & 0o7777n) === 0o620n,
            );
            const key = [info.dev, info.ino, info.ctimeNs].join(".");
            if (attempted.has(key)) return;
            requirePeer(attempted.size < 64);
            attempted.add(key);
            const next = createConnection(path);
            peer = next;
            next.once("close", () => {
              if (peer === next) peer = undefined;
            });
            receive(next);
          } catch {
            close();
          }
        };
        watcher = watch(directory, { persistent: false }, (_, name) => {
          if (!name) close();
          else if (name === file) inspect();
        });
        watcher.once("error", close).once("close", close);
        inspect();
      } catch {
        close();
      }
      return { receive: link.receive, close };
    },
  };
}
