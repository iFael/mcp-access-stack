/** Inactive preface on the existing verified connection. Never a decision. */
import { Socket } from "node:net";
import { receiveOwnerOffer, watchOwnerPort } from "./vm1-connector-peer.js";
import { createVm1OwnerPort, type Vm1OwnerPort } from "./vm1-owner-port.js";

export function presentationPort() {
  const owner = createVm1OwnerPort();
  let present: ((pin: string) => void) | undefined;
  let held = false,
    attempts = 0;
  const bind: Vm1OwnerPort["bind"] = (identity, send, live) => {
    const link = owner.bind(identity, send, live);
    present = (pin) => {
      if (!live()) throw new Error("Unavailable");
      send(JSON.stringify(["vm1-pair-v1", identity.hello, identity.instance, identity.generation, pin]));
    };
    return link;
  };
  function receive(peer: Socket) {
    const send = present;
    if (
      held ||
      attempts >= 3 ||
      !send ||
      !(peer instanceof Socket) ||
      peer.connecting ||
      peer.readyState !== "open" ||
      peer.remoteAddress ||
      peer.remotePort ||
      peer.localPort ||
      peer.readableEncoding ||
      peer.readableLength ||
      peer.writableLength
    ) {
      peer.destroy();
      return;
    }
    held = true;
    attempts++;
    peer.once("close", () => {
      held = false;
    });
    const end = performance.now() + 10000;
    const close = () => {
      peer.destroy();
    };
    const timer = setTimeout(close, 10000);
    let bytes = Buffer.alloc(0);
    function read(next: Buffer) {
      try {
        if (performance.now() >= end || bytes.length + next.length > 160 || !Buffer.isBuffer(next)) return close();
        bytes = Buffer.concat([bytes, next]);
        if (!bytes.includes(10)) return;
        const { pin } = JSON.parse(bytes.toString());
        if (
          typeof pin !== "string" ||
          !/^[0-9a-f]{64}$/.test(pin) ||
          pin === "0".repeat(64) ||
          !bytes.equals(Buffer.from(JSON.stringify({ kind: "vm1-present-v1", pin }) + "\n"))
        )
          return close();
        clearTimeout(timer);
        peer.off("data", read);
        send!(pin);
        receiveOwnerOffer(peer, owner);
        if (!peer.write('{"kind":"vm1-presented-v1","authorizes":false}\n')) close();
      } catch {
        close();
      }
    }
    peer
      .once("error", close)
      .once("end", close)
      .once("close", () => clearTimeout(timer))
      .on("data", read);
  }
  return Object.freeze({ bind, receive });
}

export function createPairedConnectorObservation(): Vm1OwnerPort {
  const port = presentationPort();
  return watchOwnerPort(port, port.receive);
}
