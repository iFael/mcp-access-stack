import { createBrowserOnlyAuthorityReceiver } from "../../../../packages/mcp-core/src/browser-only-inherited-authority.ts";

const phase = new AbortController();
const selection = Object.freeze({
  ownerScope: "fixture-owner", sessionId: "12000000-2000-4000-8000-000000000001",
  taskId: "task-12000000-2000-4000-8000-000000000002",
  tabId: "12000000-2000-4000-8000-000000000003", selectionRevision: 1,
  phase: "view-only-safe", ended: phase.signal,
});
let holdAck = false;
let heldAck;
const endpoint = {
  get connected() { return process.connected; },
  on: process.on.bind(process), off: process.off.bind(process),
  disconnect: process.disconnect?.bind(process),
  send(message, callback) {
    if (holdAck && message.type === "mcp:browser-only-authority:ack") {
      heldAck = { message, callback };
      process.send?.({ type: "fixture:ack-held" });
      return true;
    }
    return process.send?.(message, callback) ?? false;
  },
};
const authority = createBrowserOnlyAuthorityReceiver(endpoint, () => selection);
process.on("message", message => {
  if (message === "fixture:end-phase") phase.abort();
  else if (message === "fixture:hold-ack") holdAck = true;
  else if (message === "fixture:release-ack" && heldAck) {
    holdAck = false;
    process.send?.(heldAck.message, heldAck.callback);
    heldAck = undefined;
  }
  else if (message === "fixture:status") {
    const grant = authority?.current();
    process.send?.({ type: "fixture:status", grantId: grant?.binding.grantId ?? null });
  }
});
process.send?.({ type: "fixture:ready" });
