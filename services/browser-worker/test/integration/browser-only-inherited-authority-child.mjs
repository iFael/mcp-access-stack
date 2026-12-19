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
const openedMode = process.argv[2] === "opened-site";
const openReader = openedMode ? (await import("../../../../packages/mcp-core/src/browser-only-opened-site-selection.ts"))
  .createBrowserOnlyOpenedSiteReader : null;
const siteLease = new AbortController();
const workerLease = new AbortController();
let admitted;
let opened;
const site = "fixture-private-site";
const currentOpened = openReader?.(selection, workerLease.signal, {
  readOpenedSite: () => opened ?? null,
  readLocalSelection: () => selection,
  resolveAuthorizedOpen: id => admitted?.operationId === id ? admitted : null,
});
function siteAuthorization(operationId, siteId, expiresAtMs) {
  return Object.freeze({ operationId, siteId,
    ownerScope: selection.ownerScope, sessionId: selection.sessionId, taskId: selection.taskId,
    expiresAtMs, ended: siteLease.signal });
}
const authority = createBrowserOnlyAuthorityReceiver(endpoint, () => openedMode ? currentOpened?.() ?? null : selection);
process.on("message", message => {
  if (openReader && (message === "fixture:expired-site" || message === "fixture:admit-site" || message === "fixture:drift-site")) {
    if (message === "fixture:drift-site" && opened) admitted = siteAuthorization(opened.operationId, "another-site", Date.now() + 5_000);
    else {
      const expired = message === "fixture:expired-site";
      const operationId = "12000000-2000-4000-8000-00000000002" + (expired ? "0" : "1");
      opened = Object.freeze({ ...selection, operationId, siteId: site });
      admitted = siteAuthorization(operationId, site, Date.now() + (expired ? -1 : 10_000));
    }
    process.send?.({ type: "fixture:site-state", admitted: Boolean(currentOpened?.()) });
    return;
  }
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
