import { describe, expect, it, jest } from "@jest/globals";
import { BrowserOnlyDesktopControl, type DesktopControlSnapshot } from "../src/control-plane/browser-only-desktop-control.js";
import type { AdminStorage } from "../src/control-plane/device-admin-dashboard.js";

const origin = "https://edge.example";
const binary = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes),
    value => value.toString(16).padStart(2, "0")).join("");

function fixture() {
  const values = new Map<string, unknown>();
  const tx: AdminStorage = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => { values.set(key, structuredClone(value)); },
    delete: async (key: string) => values.delete(key),
  };
  let queue = Promise.resolve<unknown>(null);
  const serialize = <T>(callback: () => Promise<T>): Promise<T> => {
    const result = queue.then(callback);
    queue = result.catch(() => null);
    return result;
  };
  const anchor = {
    origin, ownerUserId: "owner-a", credentialVersion: "cv1", clientId: "owner-mcp-client",
    registrationId: "b-register", runtimeId: "b-runtime", slotRevision: 1,
    serverKeyFingerprint: "a".repeat(64), sitePolicyRevision: 2,
    expiresAtMs: Date.now() + 90_000,
  };
  const scope = {
    operationId: crypto.randomUUID(), attemptId: "b-attempt", browserEpoch: "b-epoch",
    connectionGeneration: 3, sessionId: "b-session", taskId: "b-task", tabId: "b-tab",
    selectionRevision: 7, siteId: "permitted", originSha256: "c".repeat(64),
    leaseExpiresAtMs: Date.now() + 90_000,
  };
  const snapshot: DesktopControlSnapshot = { ...anchor, ...scope };
  const connection = {};
  let current: DesktopControlSnapshot | null = snapshot;
  let currentOwner = anchor;
  let enabled = true;
  const proofGate = jest.fn(async () => true);
  const calls = new Set<string>();
  const readOwner = async (_tx: AdminStorage, request: Request) =>
    request.headers.get("cookie") === "setup=fixture" ? {
      ...currentOwner, setupSessionExpiresAtMs: Date.now() + 60_000, sessionId: "setup-a",
    } : null;
  const control = new BrowserOnlyDesktopControl({
    enabled: () => enabled, origin,
    runSerialized: serialize, transact: async fn => fn(tx),
    readExplicitOwnerSession: readOwner, readRevocationOwnerSession: readOwner,
    confirmOwnerPassword: async (_tx, _owner, candidate) => candidate === "test-only-owner-password",
    readCurrentControlScope: async (_tx, candidate) => candidate === connection ? current : null,
    readInputAdmission: proofGate,
  });
  const setupRequest = (cookie = "setup=fixture", suppliedOrigin = origin) => new Request(origin + "/setup/vm2", {
    method: "POST", headers: { origin: suppliedOrigin, "sec-fetch-site": "same-origin", cookie },
  });
  const controlRequest = new Request(origin + "/viewer/runtime/b-runtime/b-epoch/b-task/b-tab/desktop", {
    headers: { origin, upgrade: "websocket" },
  });
  const send = jest.fn((value: DesktopControlSnapshot) => { calls.add(value.tabId); return true; });
  return {
    control, setupRequest, controlRequest, proofGate, values, send, calls, connection, snapshot,
    setReceipt: (value: DesktopControlSnapshot | null) => { current = value; },
    setOwnerVersion: (credentialVersion: string) => {
      currentOwner = { ...currentOwner, credentialVersion };
      current = current && { ...current, credentialVersion };
    },
    off: () => { enabled = false; },
  };
}

async function browserKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  expect(pair.privateKey.extractable).toBe(false);
  return {
    publicKey: binary(await crypto.subtle.exportKey("raw", pair.publicKey)),
    sign: async (statement: string) => binary(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(statement),
    )),
  };
}

async function pair(f: ReturnType<typeof fixture>, key: Awaited<ReturnType<typeof browserKey>>) {
  const choice = await f.control.beginPairing(f.setupRequest(), key.publicKey);
  expect(choice?.statement).toContain("mcp-vm2-desktop-control-v1");
  expect(await f.control.confirmPairing(f.setupRequest(), choice!.id, await key.sign(choice!.statement),
    "approve-this-desktop", "test-only-owner-password")).toBe(true);
  return choice!;
}

describe("VM2 desktop authority (no route or transport installed)", () => {
  it("requires explicit owner reauthentication and local key proof, then gates each dispatch by the current selection", async () => {
    const f = fixture();
    const key = await browserKey();
    const wrongKey = await browserKey();
    const choice = await pair(f, key);
    expect(await f.control.confirmPairing(f.setupRequest(), choice.id, await key.sign(choice.statement),
      "approve-this-desktop", "test-only-owner-password")).toBe(false);
    expect(await f.control.dispatchControl(f.connection, f.send)).toBe(false);
    const first = (await f.control.beginControl(f.controlRequest, f.connection))!;
    expect(await f.control.confirmControl(f.connection, first.id, await wrongKey.sign(first.statement))).toBe(false);
    expect(await f.control.confirmControl(f.connection, first.id, await key.sign(first.statement))).toBe(false);
    const next = (await f.control.beginControl(f.controlRequest, f.connection))!;
    expect(await f.control.confirmControl({}, next.id, await key.sign(next.statement))).toBe(false);
    expect(await f.control.confirmControl(f.connection, next.id, await key.sign(next.statement))).toBe(true);
    expect(f.control.controlFrameDigestRequired(f.connection)).toBe(false);
    expect(f.control.controlFrameDigestRequired({})).toBeNull();
    expect(await f.control.dispatchControl(f.connection, f.send)).toBe(true);
    expect([...f.calls]).toEqual(["b-tab"]);
    f.setReceipt({ ...f.snapshot, selectionRevision: 8 });
    expect(await f.control.dispatchControl(f.connection, f.send)).toBe(false);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("rejects Viewer cookies, cross-origin setup, and OFF even with valid public key", async () => {
    const f = fixture();
    const key = await browserKey();
    expect(await f.control.beginPairing(f.setupRequest("__Host-mcp-vm2-watch=fixture"), key.publicKey)).toBeNull();
    expect(await f.control.beginPairing(f.setupRequest(undefined, "https://not-edge.example"), key.publicKey)).toBeNull();
    expect(await f.control.beginControl(f.controlRequest, f.connection)).toBeNull();
    f.off();
    expect(await f.control.beginPairing(f.setupRequest(), key.publicKey)).toBeNull();
    expect(f.values.size).toBe(0);
  });

  it("revokes offline, kills stale proofs after credential rotation, and requires a separate input gate", async () => {
    const f = fixture();
    const key = await browserKey();
    const choice = await pair(f, key);
    const challenge = (await f.control.beginControl(f.controlRequest, f.connection))!;
    expect(await f.control.confirmControl(f.connection, challenge.id, await key.sign(challenge.statement))).toBe(true);
    f.proofGate.mockResolvedValue(false);
    expect(await f.control.dispatchControl(f.connection, f.send)).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
    const challenge2 = (await f.control.beginControl(f.controlRequest, f.connection))!;
    f.setOwnerVersion("cv2");
    expect(await f.control.confirmControl(f.connection, challenge2.id, await key.sign(challenge2.statement))).toBe(false);
    f.setReceipt(null);
    expect(await f.control.revoke(f.setupRequest(), choice.nextRevision, "revoke-this-desktop",
      "test-only-owner-password")).toBe(true);
    f.setReceipt({ ...f.snapshot, credentialVersion: "cv2" });
    expect(await f.control.beginControl(f.controlRequest, f.connection)).toBeNull();
  });
});
