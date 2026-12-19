import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "@jest/globals";
import {
  createBrowserOnlyAuthoritySender, type BrowserOnlyInheritedGrant,
} from "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";

const linux = process.platform === "linux" ? it : it.skip;

function forkFixture(mode = "") {
  const child = fork(fileURLToPath(new URL("browser-only-inherited-authority-child.mjs", import.meta.url)), mode ? [mode] : [], {
    execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  function message(type: string): Promise<{ type: string; grantId?: string | null; admitted?: boolean }> {
    return new Promise((resolve, reject) => {
      const finish = () => { child.off("message", receive); child.off("exit", exit); };
      const receive = (value: { type?: string; grantId?: string | null; admitted?: boolean }) => {
        if (value.type !== type) return;
        finish();
        resolve({ ...value, type });
      };
      const exit = () => { finish(); reject(new Error("The inherited authority child exited")); };
      child.on("message", receive);
      child.once("exit", exit);
    });
  }
  return { child, message };
}

async function stopFixture(child: ReturnType<typeof fork>) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
}

function fixtureGrant(): BrowserOnlyInheritedGrant {
  return {
    purpose: "view-frame", grantId: "12000000-2000-4000-8000-000000000005",
    sessionRef: "12000000-2000-4000-8000-000000000006",
    ownerUserId: "fixture-owner", registrationId: "registration-b", slotId: "auxiliary", slotRevision: 1,
    runtimeId: "rt_12000000-2000-4000-8000-000000000007", browserEpoch: "12000000-2000-4000-8000-000000000008",
    taskId: "task-12000000-2000-4000-8000-000000000002", tabId: "12000000-2000-4000-8000-000000000003",
    selectionRevision: 1, connectionGeneration: 1, attemptId: "bca_12000000-2000-4000-8000-000000000009",
    expiresAtMs: Date.now() + 10_000, leaseExpiresAtMs: Date.now() + 20_000,
  };
}

linux("authorizes only the exact currently selected B grant over the chosen child's inherited IPC", async () => {
  const { child, message } = forkFixture();
  let exact: BrowserOnlyInheritedGrant | undefined;
  const sender = createBrowserOnlyAuthoritySender(child, candidate => candidate === exact);
  const grant = fixtureGrant();
  function control() { return new AbortController().signal; }
  async function status() {
    const reply = message("fixture:status");
    child.send("fixture:status");
    return (await reply).grantId;
  }
  try {
    await message("fixture:ready");
    if (!sender) throw new Error("Expected an explicitly selected Linux authority child");
    expect(await status()).toBeNull();
    await expect(sender.authorize(grant, control())).resolves.toBe(false);
    const wrongRevision = { ...grant, grantId: "12000000-2000-4000-8000-000000000012", selectionRevision: 2 };
    exact = wrongRevision;
    await expect(sender.authorize(wrongRevision, control())).resolves.toBe(false);
    expect(await status()).toBeNull();
    exact = grant;
    const authorizing = sender.authorize(grant, control());
    expect(sender.signalFor(grant)).toBeNull();
    await expect(authorizing).resolves.toBe(true);
    expect(sender.signalFor(grant)?.aborted).toBe(false);
    expect(await status()).toBe(grant.grantId);
    sender.revoke(grant);
    expect(await status()).toBeNull();
    await expect(sender.authorize(grant, control())).resolves.toBe(false);
    const successor = { ...grant, grantId: "12000000-2000-4000-8000-000000000010",
      expiresAtMs: Date.now() + 750 };
    exact = successor;
    await expect(sender.authorize(successor, control())).resolves.toBe(true);
    sender.revoke(grant);
    expect(await status()).toBe(successor.grantId);
    const expires = sender.signalFor(successor);
    await new Promise<void>(resolve => setTimeout(resolve, Math.max(0, successor.expiresAtMs - Date.now()) + 20));
    expect(await status()).toBeNull();
    expect(expires?.aborted).toBe(true);

    const next = { ...grant, grantId: "12000000-2000-4000-8000-000000000011" };
    exact = next;
    await expect(sender.authorize(next, control())).resolves.toBe(true);
    const phase = sender.signalFor(next);
    child.send("fixture:end-phase");
    expect(await status()).toBeNull();
    expect(phase?.aborted).toBe(true);

    // The same child cannot accept a new lease or a late ACK under the old one.
    const changedLease = { ...grant, grantId: "12000000-2000-4000-8000-000000000013", connectionGeneration: 2 };
    exact = changedLease;
    await expect(sender.authorize(changedLease, control())).resolves.toBe(false);
    await expect(sender.authorize(successor, control())).resolves.toBe(false);
  } finally {
    sender?.close();
    await stopFixture(child);
  }
});

linux("binds the privately opened B site to the exact Worker selection and ends the view on drift", async () => {
  const { child, message } = forkFixture("opened-site");
  const grant = fixtureGrant();
  let admittedGrant: BrowserOnlyInheritedGrant | undefined;
  const sender = createBrowserOnlyAuthoritySender(child, candidate => candidate === admittedGrant);
  const upstream = new AbortController();
  const withGrantId = (digit: string) => ({ ...grant, grantId: "12000000-2000-4000-8000-00000000002" + digit });
  const authorize = (candidate: BrowserOnlyInheritedGrant) => {
    admittedGrant = candidate;
    if (!sender) throw new Error("Expected a capability on the selected child's channel");
    return sender.authorize(candidate, upstream.signal);
  };
  const site = async (command: string) => {
    const reply = message("fixture:site-state");
    child.send(command);
    return (await reply).admitted;
  };
  try {
    await message("fixture:ready");
    await expect(authorize(withGrantId("2"))).resolves.toBe(false);
    await expect(site("fixture:expired-site")).resolves.toBe(false);
    await expect(authorize(withGrantId("3"))).resolves.toBe(false);
    await expect(site("fixture:admit-site")).resolves.toBe(true);
    await expect(authorize({ ...withGrantId("4"), selectionRevision: 2 })).resolves.toBe(false);
    const current = withGrantId("5");
    await expect(authorize(current)).resolves.toBe(true);
    const view = sender?.signalFor(current);
    expect(view?.aborted).toBe(false);
    await expect(site("fixture:drift-site")).resolves.toBe(false);
    expect(view?.aborted).toBe(true);
    // A resurfacing policy with the same consumed open cannot reactivate.
    await expect(site("fixture:admit-site")).resolves.toBe(false);
    await expect(authorize(withGrantId("6"))).resolves.toBe(false);
  } finally {
    upstream.abort();
    sender?.close();
    await stopFixture(child);
  }
});

linux("ignores an ACK received after the exact Edge decision ended and does not inherit it to a new child", async () => {
  const { child, message } = forkFixture();
  const grant = fixtureGrant();
  let live = true;
  const sender = createBrowserOnlyAuthoritySender(child, candidate => live && candidate === grant);
  try {
    await message("fixture:ready");
    if (!sender) throw new Error("Expected the test B worker IPC");
    const held = message("fixture:ack-held");
    child.send("fixture:hold-ack");
    const offered = sender.authorize(grant, new AbortController().signal);
    await held;
    expect(sender.signalFor(grant)).toBeNull();
    live = false; // Current authority is withdrawn while ACK is buffered by the child.
    child.send("fixture:release-ack");
    await expect(offered).resolves.toBe(false);
    expect(sender.signalFor(grant)).toBeNull();
  } finally {
    sender?.close();
    await stopFixture(child);
  }
  const distinct = forkFixture();
  try {
    await distinct.message("fixture:ready");
    const status = distinct.message("fixture:status");
    distinct.child.send("fixture:status");
    expect((await status).grantId).toBeNull();
  } finally { await stopFixture(distinct.child); }
});
