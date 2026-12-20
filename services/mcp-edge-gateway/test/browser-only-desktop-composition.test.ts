import { runInNewContext } from "node:vm";
import {
  browserOnlyDesktopSetupClient, browserOnlyDesktopWatchClient,
} from "../src/control-plane/browser-only-desktop-client.js";
import { expect, test } from "@jest/globals";
import { createBrowserOnlyDesktopComposition } from "../src/control-plane/browser-only-desktop-composition.js";
import { consumeBrowserOnlyDesktopDispatchTicket, type BrowserOnlyDesktopRoutePorts } from "../src/control-plane/browser-only-desktop-route.js";
import { browserOnlyViewerPath } from "../src/control-plane/browser-only-viewer-sessions.js";
import { readBrowserOnlyEnrollmentSlotPolicy } from "../src/control-plane/runtime.js";
import type { AdminStorage } from "../src/control-plane/device-admin-dashboard.js";
import { acceptsBrowserOnlyDesktopSetup, renderBrowserOnlyDesktopSetupPage } from
  "../src/control-plane/browser-only-desktop-setup-page.js";
import { renderBrowserOnlyWatchPage } from "../src/control-plane/browser-only-viewer-watch-page.js";

test("an already-open desktop re-reads local pairing without focus; hints never grant control", async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const authorized = { ...pair, revision: 1 };
  let record: typeof authorized | undefined;
  let sockets = 0;
  let lookups = 0;
  const events: Array<(event: { data: unknown }) => void> = [];
  class Element {
    hidden = true;
    addEventListener() {}
  }
  class Button extends Element {}
  class Anchor extends Element {}
  class Canvas extends Element {}
  const toggle = new Button();
  const pairing = new Anchor();
  const selectors = new Map<string, Element>([
    ["[data-mcp-vm2-control]", toggle], ["[data-mcp-vm2-desktop-link]", pairing],
    ["canvas[data-mcp-vm2-frame]", new Canvas()], ["[data-mcp-vm2-control-status]", new Element()],
  ]);
  class FixtureBroadcastChannel {
    constructor(topic: string) { expect(topic).toBe("mcp-vm2-desktop-credential-v1"); }
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      expect(type).toBe("message");
      events.push(listener);
    }
  }
  const indexedDB = {
    open() {
      ++lookups;
      const tx = { oncomplete: () => {}, objectStore: () => ({ get: () => ({ result: record }) }) };
      const req = { onsuccess: () => {}, result: {
        transaction() { queueMicrotask(() => tx.oncomplete()); return tx; },
        close() {},
      } };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  };
  const inject = (fine: boolean) => runInNewContext(browserOnlyDesktopWatchClient, {
    document: { querySelector: (name: string) => selectors.get(name), addEventListener() {} },
    window: { addEventListener() {} }, isSecureContext: true, indexedDB, crypto,
    matchMedia: () => ({ matches: fine }), HTMLButtonElement: Button, HTMLAnchorElement: Anchor,
    HTMLCanvasElement: Canvas, BroadcastChannel: FixtureBroadcastChannel, WebSocket: class { constructor() { ++sockets; } },
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const publish = (data: unknown) => { for (const observe of events) observe({ data }); };
  inject(false);
  expect(events).toHaveLength(0);
  expect(lookups).toBe(0);
  inject(true);
  await flush();
  expect(events).toHaveLength(1);
  expect(toggle.hidden).toBe(true);
  expect(pairing.hidden).toBe(false);
  publish("refresh");
  await flush();
  expect(toggle.hidden).toBe(true);
  record = authorized;
  publish({ type: "refresh", approved: true });
  await flush();
  expect(toggle.hidden).toBe(true);
  publish("refresh");
  await flush();
  expect(toggle.hidden).toBe(false);
  expect(pairing.hidden).toBe(true);
  record = undefined;
  publish("refresh");
  await flush();
  expect(toggle.hidden).toBe(true);
  expect(pairing.hidden).toBe(false);
  expect(sockets).toBe(0);
  expect(browserOnlyDesktopSetupClient).toMatch(/await writeDesktop\(\{[^\n]+\}\);\s+announceLocalCredentialChanged\(\);\s+say\("Controle autorizado neste navegador\."\)/u);
  expect(browserOnlyDesktopSetupClient).toMatch(/await deleteDesktop\(\);\s+announceLocalCredentialChanged\(\);\s+say\("Controle revogado\."\)/u);
});

test("mounted setup receives only exact owner requests and hides desktop affordances without approval", async () => {
  const origin = "https://vm2.example";
  const path = origin + "/setup/vm2/desktop";
  expect(acceptsBrowserOnlyDesktopSetup(new Request(path), null)).toBe(false);
  expect(acceptsBrowserOnlyDesktopSetup(new Request(path), origin)).toBe(true);
  expect(acceptsBrowserOnlyDesktopSetup(new Request(path + "?token=fixture"), origin)).toBe(false);
  expect(acceptsBrowserOnlyDesktopSetup(new Request(path, { method: "POST", headers: {
    origin: "https://other.example", "sec-fetch-site": "cross-site",
  } }), origin)).toBe(false);
  const signedOut = renderBrowserOnlyWatchPage(false, { origin });
  expect(await signedOut.text()).not.toContain("data-mcp-vm2-control");
  expect(signedOut.headers.get("content-security-policy")).not.toContain("wss:");
  const watch = renderBrowserOnlyWatchPage(true, { origin });
  const html = await watch.text();
  expect(html).toContain("data-mcp-vm2-control hidden");
  expect(html).toContain('data-mcp-vm2-desktop-link hidden target="_blank" rel="noopener noreferrer"');
  expect(watch.headers.get("content-security-policy")).toContain("connect-src 'self' wss://vm2.example;");
  expect(await renderBrowserOnlyDesktopSetupPage(false).text()).not.toContain("data-mcp-vm2-desktop-pair");
  expect(await renderBrowserOnlyDesktopSetupPage(true).text()).toContain("data-mcp-vm2-desktop-pair hidden");
});

const origin = "https://vm2.example";
const id = (i: number) => "12345678-0000-4000-8000-" + String(i).padStart(12, "0");
const aux = { ownerUserId: "usr_" + id(1), registrationId: "brg_" + id(2), runtimeId: "rt_" + id(3) };
const slot = readBrowserOnlyEnrollmentSlotPolicy({ MCP_PUBLIC_BASE_URL: origin,
  MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({ version: 1, revision: 2, ...aux }) })!;
const scope = { runtimeId: slot.runtimeId, browserEpoch: id(4), taskId: "task-" + id(5), tabId: id(6) };
const path = browserOnlyViewerPath(scope);
const pass = "synthetic-fixture-owner-only";
const hex = (value: ArrayBuffer) => Buffer.from(value).toString("hex");
const digest = async (text: string) => Buffer.from(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(text))).toString("base64url");
const input = (sequence: number, event: Record<string, unknown>) => ({ type: "input", sequence, event });

class ClientSocket {
  closed = false;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly handlers = new Map<string, (event: MessageEvent) => void | Promise<void>>();
  accept() {}
  close() { this.closed = true; }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  addEventListener(type: string, listener: (event: MessageEvent) => void | Promise<void>) { this.handlers.set(type, listener); }
  async receive(value: unknown) { await this.handlers.get("message")?.({ data: JSON.stringify(value) } as MessageEvent); }
  async end() { await this.handlers.get("close")?.({} as MessageEvent); }
}

async function fixture() {
  const now = Date.now();
  const credentialVersion = id(7);
  const values = new Map<string, unknown>([["owner:user-id:v1", slot.ownerUserId], ["owner:credential-material:v1", {
    ownerVerifierHash: await digest(pass), signingKey: await digest("synthetic-signing-key"), credentialVersion,
  }]]);
  const store: AdminStorage & { transaction<T>(work: (tx: AdminStorage) => Promise<T>): Promise<T> } = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key, value) => { values.set(key, structuredClone(value)); },
    delete: async key => values.delete(key), transaction: async work => work(store),
  };
  const receipt = { ...aux, ...scope, slotRevision: 2, operationId: id(8), attemptId: "bca_" + id(9), sessionId: id(10),
    siteId: "synthetic", policyRevision: 4, selectionRevision: 9, connectionGeneration: 6,
    originSha256: "a".repeat(64), expiresAtMs: now + 4500, leaseExpiresAtMs: now + 45_000 };
  let current = receipt;
  let eligible = true;
  const observedMetadata: Array<string | null> = [];
  const applied: Array<Parameters<BrowserOnlyDesktopRoutePorts["forward"]>[0]> = [];
  let queue = Promise.resolve<unknown>(null);
  const desktop = createBrowserOnlyDesktopComposition({
    origin, enabled: () => true, store,
    lane: {
      runAuthorityMutation<T>(work: () => Promise<T>) { const next = queue.then(work); queue = next.catch(() => null); return next; },
      readBrowserOnlyDesktopTarget: async (_tx, selected) => !selected || browserOnlyViewerPath(selected) === path ? {
        receipt: current, keyFingerprint: "b".repeat(64), slot, clientId: "mcp-" + id(11), authorityExpiresAtMs: now + 90_000,
      } : null,
      sendAuthorizedBrowserOnlyDesktopInput(command, signal, ticket) {
        if (signal.aborted || !consumeBrowserOnlyDesktopDispatchTicket(ticket, command) ||
            command.binding.tabId !== receipt.tabId || command.binding.selectionRevision !== current.selectionRevision) return null;
        applied.push(command);
        return Promise.resolve("applied");
      },
    },
    setup: {
      readBrowserOnlyConnectionOwner: async (_tx, request, exactSlot) =>
        exactSlot.ownerUserId === slot.ownerUserId && request.headers.get("cookie") === "setup=fixture"
          ? { sessionStorageKey: "fixture:setup", userId: slot.ownerUserId, credentialVersion, expiresAt: now + 45_000 } : null,
      beginBrowserOnlyConnectionSession: async () => null,
    },
    readWatchEligibility: async (_tx, request, target) => {
      observedMetadata.push(request.headers.get("sec-fetch-site"));
      return eligible && browserOnlyViewerPath(target) === path && request.headers.get("origin") === origin &&
        request.headers.get("upgrade") === "websocket" && request.headers.get("cookie") === "watch=fixture";
    },
  });
  const setup = (body: unknown, cookie = "setup=fixture") => desktop.setup(new Request(origin + "/setup/vm2/desktop", {
    method: "POST", headers: { origin, cookie, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const attach = (socket: ClientSocket, fetchSite?: "same-origin") => desktop.serve(new Request(origin + path + "/desktop", {
    headers: { origin, cookie: "watch=fixture", upgrade: "websocket", "user-agent": "Chromium desktop",
      ...(fetchSite ? { "sec-fetch-site": fetchSite } : {}) },
  }), scope, socket);
  return { attach, setup, applied, observedMetadata, rotate: () => { current = { ...current, selectionRevision: 10 }; },
    stopWatching: () => { eligible = false; } };
}
async function sign(pair: CryptoKeyPair, statement: unknown) {
  if (typeof statement !== "string") throw new Error("Missing fixture challenge");
  return hex(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    pair.privateKey, new TextEncoder().encode(statement)));
}

test("separate desktop proof on the same Viewer URL, before effects and after exact scope changes", async () => {
  const f = await fixture();
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = hex(await crypto.subtle.exportKey("raw", key.publicKey));
  expect(key.privateKey.extractable).toBe(false);
  expect((await f.setup({ action: "begin", publicKey }, "watch=fixture")).status).toBe(404);
  const start = await f.setup({ action: "begin", publicKey });
  expect(start.status).toBe(200);
  const challenge = await start.json() as { id: string; statement: string; nextRevision: number };
  const confirmation = { action: "confirm", id: challenge.id, signature: await sign(key, challenge.statement),
    choice: "approve-this-desktop", password: pass };
  expect((await f.setup(confirmation)).status).toBe(200);
  expect((await f.setup(confirmation)).status).toBe(404);
  const pc = new ClientSocket(), noKey = new ClientSocket(), stale = new ClientSocket(), reordered = new ClientSocket();
  const authorize = async (socket: ClientSocket, site?: "same-origin") => {
    expect(await f.attach(socket, site)).toBe(true);
    const { id: challengeId, statement } = socket.sent[0] ?? {};
    await socket.receive({ type: "proof", id: challengeId, signature: await sign(key, statement) });
    expect(socket.sent[1]).toEqual({ type: "ready" });
  };
  try {
    await authorize(pc);
    expect(f.observedMetadata.length).toBeGreaterThan(1);
    expect(f.observedMetadata.every(value => value === null)).toBe(true);
    expect(await f.attach(noKey)).toBe(true);
    const click = input(1, { kind: "click", x: 18, y: 22, width: 800, height: 600 });
    await noKey.receive(click);
    expect(noKey.closed).toBe(true);
    expect(f.applied).toHaveLength(0);
    await pc.receive(click);
    await pc.receive(input(2, { kind: "text", text: "VM2 fixture" }));
    expect(pc.sent.slice(2)).toEqual([{ type: "applied", sequence: 1 }, { type: "applied", sequence: 2 }]);
    expect(f.applied.map(row => row.binding.tabId)).toEqual([scope.tabId, scope.tabId]);
    const metadataBefore = f.observedMetadata.length;
    await authorize(reordered, "same-origin");
    expect(f.observedMetadata.slice(metadataBefore).length).toBeGreaterThan(1);
    expect(f.observedMetadata.slice(metadataBefore).every(value => value === "same-origin")).toBe(true);
    await reordered.receive(input(2, { kind: "text", text: "too early" }));
    expect(reordered.closed).toBe(true);
    await authorize(stale);
    f.rotate();
    await stale.receive(click);
    expect(stale.closed).toBe(true);
    expect(f.applied).toHaveLength(2);
    const fresh = new ClientSocket();
    try {
      await authorize(fresh);
      await fresh.receive(click);
      expect(f.applied.at(-1)?.binding.selectionRevision).toBe(10);
      expect((await f.setup({ action: "revoke", expectedRevision: challenge.nextRevision,
        choice: "revoke-this-desktop", password: pass })).status).toBe(200);
      await fresh.receive(input(2, { kind: "key", key: "Home" }));
      expect(fresh.closed).toBe(true);
      expect(f.applied).toHaveLength(3);
    } finally { await fresh.end(); }
  } finally { await Promise.all([pc.end(), noKey.end(), reordered.end(), stale.end()]); }
});
