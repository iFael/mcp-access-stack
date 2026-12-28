// Disabled receiver. The trusted application exclusively owns the launcher,
// authenticates the sender and maps the recipient independently of the pipe.
import { ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { Readable } from "node:stream";
import type { PrivateDelivery } from "./FirstOwnerDesktop.mts";

type Receiver = ChildProcessByStdio<null, Readable, Readable>;

export function privateProcess(launch: () => Receiver, withdrawal: AbortSignal): PrivateDelivery {
  const lost = new AbortController();
  let child: Receiver | undefined, opened = false, bytes = 0;
  function stop() {
    if (!lost.signal.aborted) {
      withdrawal.removeEventListener("abort", stop);
      lost.abort();
      input.destroy();
    }
    const peer = child;
    child = undefined;
    if (peer) {
      peer.stdout?.destroy();
      peer.stderr?.destroy();
      if (peer.exitCode === null && peer.signalCode === null) {
        try { peer.kill("SIGKILL"); } catch { /* Observation already closed. */ }
      }
    }
  }
  const input = new Readable({
    read() {
      // The desktop first checks the active subject, client, repository and
      // original registration. Only then can it start the dedicated child.
      if (opened || lost.signal.aborted) return;
      opened = true;
      try {
        const peer = launch();
        if (!(peer instanceof ChildProcess)) return stop();
        child = peer;
        peer.once("exit", stop).once("error", stop).once("close", stop);
        const { stdout, stderr } = peer;
        const descriptors: readonly unknown[] = peer.stdio;
        if (lost.signal.aborted || withdrawal.aborted || peer.stdin !== null || peer.connected ||
            descriptors.length !== 3 || descriptors[0] !== null ||
            descriptors[1] !== stdout || descriptors[2] !== stderr ||
            peer.exitCode !== null || peer.signalCode !== null || !stdout || !stderr || stdout === stderr ||
            [stdout, stderr].some(stream => !stream.readable || stream.readableEncoding ||
              stream.readableObjectMode || stream.readableFlowing !== null || stream.readableLength ||
              stream.listenerCount("data") || stream.listenerCount("readable"))) return stop();
        stderr.once("data", stop).once("error", stop).once("end", stop).once("close", stop);
        stdout.once("error", stop).once("end", stop).once("close", stop);
        stdout.on("data", (chunk: Buffer) => {
          if (lost.signal.aborted || withdrawal.aborted || !Buffer.isBuffer(chunk) || !chunk.length ||
              (bytes += chunk.length) > 392 || !input.push(chunk)) stop();
        });
      } catch { stop(); }
    },
    destroy(error, done) { stop(); done(error); },
  });
  if (withdrawal.aborted) stop();
  else withdrawal.addEventListener("abort", stop, { once: true });
  return Object.freeze({ input, lost: lost.signal });
}
