import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@jest/globals";
import type { BrowserExecutor } from "@vs-code-gpt/shared";
import { ScopedBrowserWorkerPool } from "../../mcp-gateway/src/browser/scoped-browser-worker-pool.js";
import { selectBrowserExecutionRoute } from "../src/control-plane/browser-routing.js";

const OWNER = "user:fixture-owner";
const OTHER_OWNER = "user:fixture-other-owner";
const HOST = "fixture-host";
const OTHER_HOST = "fixture-other-host";
const RUNTIME = "rt_11111111-1111-4111-8111-111111111111";
const EPOCH = "11111111-1111-4111-8111-111111111112";
const OLD_EPOCH = "11111111-1111-4111-8111-111111111113";
const CONTROL = "11111111-1111-4111-8111-111111111114";
const MARKER = "fixture-marker";

// A test-only policy, metadata store and browser. The pool and its cleanup are
// real; the marker is ordinary fixture data, not a profile or a login session.
type Grant = { owner: string; host: string; expiresAt: number; revoked: boolean };
type FixtureStore = { read(key: string): Grant | undefined; write(key: string, grant: Grant): void };
type FixtureOptions = { host?: string; epoch?: string; now?: () => number; store?: FixtureStore; purge?: (profile: string) => Promise<void> };
type Choice = { kind: "ephemeral" } | { kind: "retained"; profile: string } | { kind: "unavailable" };
type Invocation = { owner: string; choice: Exclude<Choice, { kind: "unavailable" }>; seed: boolean };

const activeStateRoots = new Set<string>();
const poolClosers: Array<() => Promise<void>> = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(poolClosers.splice(0).map((close) => close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "profile-restart-fixture-"));
  roots.push(root);
  return root;
}

function bindingKey(owner: string, host: string): string {
  return createHash("sha256").update(JSON.stringify([owner, host])).digest("hex");
}

function choiceFor(root: string, owner: string, host: string, mode: "ephemeral" | "retained", options: FixtureOptions): Choice {
  if (mode === "ephemeral") return { kind: "ephemeral" };
  try {
    const key = bindingKey(owner, host);
    const grant = options.store?.read(key);
    const now = options.now?.() ?? 1000;
    if (grant?.owner !== owner || grant.host !== host || grant.revoked !== false ||
        !Number.isFinite(now) || !Number.isFinite(grant.expiresAt) || now >= grant.expiresAt) {
      return { kind: "unavailable" };
    }
    return { kind: "retained", profile: path.join(root, "retained", key) };
  } catch {
    return { kind: "unavailable" };
  }
}

function fixtureStore(grants = new Map<string, Grant>()): FixtureStore {
  return { read: (key) => grants.get(key), write: (key, grant) => { grants.set(key, grant); } };
}

function consent(store: FixtureStore, owner = OWNER, host = HOST, expiresAt = 2000): void {
  store.write(bindingKey(owner, host), { owner, host, expiresAt, revoked: false });
}

async function fixturePool(root: string, options: FixtureOptions = {}) {
  const host = options.host ?? HOST;
  const invocation = new AsyncLocalStorage<Invocation>();
  let starts = 0;
  let closes = 0;
  const stateRoot = path.join(root, "ephemeral", host);
  // create/close remove browser-scopes, so a state root has one live fixture pool.
  if (activeStateRoots.has(stateRoot)) throw new Error("Overlapping fixture pools for the same state root.");
  activeStateRoots.add(stateRoot);
  const pool = await ScopedBrowserWorkerPool.create({
    releaseRoot: root,
    stateRoot,
    startWorker: async ({ stateRoot }) => {
      const serial = ++starts;
      const taskId = "fixture-task-" + serial;
      const tabId = "fixture-tab-" + serial;
      return {
        client: {
          async open(_input: unknown, context: { ownerScope: string }) {
            const selected = invocation.getStore();
            if (!selected || selected.owner !== context.ownerScope) {
              throw new Error("Missing authenticated fixture scope.");
            }
            const profile = selected.choice.kind === "retained" ? selected.choice.profile : stateRoot;
            const file = path.join(profile, MARKER);
            const found = await markerExists(file);
            if (selected.seed) {
              await mkdir(profile, { recursive: true });
              await writeFile(file, "synthetic");
            }
            return { tab: { taskId, tabId }, fixtureStatePresent: found };
          },
          async finishTask() {
            return { completed: true, taskId, closedTabs: 1, closedTabIds: [tabId], browserClosed: true };
          },
        } as unknown as BrowserExecutor,
        async viewerControl() {},
        async close() { closes += 1; },
      };
    },
  }).catch((cause: unknown) => {
    activeStateRoots.delete(stateRoot);
    throw cause;
  });
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= pool.close().then(() => { activeStateRoots.delete(stateRoot); }));
  poolClosers.push(close);
  let tab: { taskId: string; tabId: string } | undefined;
  const opened = new Set<string>();
  return {
    starts: () => starts,
    closes: () => closes,
    close,
    status: (owner = OWNER) => pool.status({}, { ownerScope: owner }),
    async open(owner = OWNER, mode: "ephemeral" | "retained" = "ephemeral", seed = false, affinityEpoch?: string) {
      if (affinityEpoch !== undefined) {
        const route = selectBrowserExecutionRoute({
          remote: { runtimeId: RUNTIME, online: true, browserEpoch: options.epoch ?? EPOCH },
          affinityRuntime: { runtimeId: RUNTIME, version: 3, browserEpoch: affinityEpoch },
          companionDeviceIds: [],
        });
        if (route.kind === "error") return { kind: "denied", code: route.code };
      }
      const choice = choiceFor(root, owner, host, mode, options);
      if (choice.kind === "unavailable") return { kind: "denied", code: "PROFILE_UNAVAILABLE" };
      const result = await invocation.run({ owner, choice, seed }, () =>
        pool.open({ url: "https://example.test" }, { ownerScope: owner })
      ) as unknown as { tab: { taskId: string; tabId: string }; fixtureStatePresent: boolean };
      tab = result.tab;
      opened.add(owner);
      return { kind: "opened", fixtureStatePresent: result.fixtureStatePresent };
    },
    async legacyKeep(owner = OWNER) {
      if (!tab) throw new Error("No fixture task to retain.");
      await pool.viewerControl({ ...tab, controlId: CONTROL, action: "release", keepSession: true }, { ownerScope: owner });
      await pool.finishTask({}, { ownerScope: owner });
    },
    async revoke(owner = OWNER) {
      const key = bindingKey(owner, host);
      const grant = options.store?.read(key);
      if (!options.store || grant?.owner !== owner || grant.host !== host) return "unavailable";
      // Revoke access first. Cleanup failure cannot restore eligibility.
      options.store.write(key, { ...grant, revoked: true });
      try {
        if (opened.has(owner)) {
          await pool.finishTask({}, { ownerScope: owner });
          opened.delete(owner);
        }
        const profile = path.join(root, "retained", key);
        if (options.purge) await options.purge(profile);
        else await rm(profile, { recursive: true, force: true });
        return "purged";
      } catch {
        return "revoked-purge-pending";
      }
    },
  };
}

async function markerExists(file: string): Promise<boolean> {
  try { await access(file); return true; }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}

function retainedMarker(root: string, owner = OWNER, host = HOST): string {
  return path.join(root, "retained", bindingKey(owner, host), MARKER);
}

const missingProfile = { kind: "denied", code: "PROFILE_UNAVAILABLE" };
const emptyProfile = { kind: "opened", fixtureStatePresent: false };
const previousMarker = { kind: "opened", fixtureStatePresent: true };

describe("synthetic profile retention contract across pool recreation", () => {
  it("does not start a worker on idle status and keeps default profiles ephemeral", async () => {
    const root = await newRoot();
    const old = await fixturePool(root);
    await expect(old.status()).resolves.toMatchObject({ state: "disconnected" });
    expect(old.starts()).toBe(0);
    await expect(old.open(OWNER, "ephemeral", true)).resolves.toEqual(emptyProfile);
    await old.close();
    expect(old.closes()).toBe(1);
    const next = await fixturePool(root);
    await expect(next.open()).resolves.toEqual(emptyProfile);
  });

  it("does not treat keepSession until server restart as durable consent", async () => {
    const root = await newRoot();
    const old = await fixturePool(root);
    await old.open(OWNER, "ephemeral", true);
    await old.legacyKeep();
    await expect(old.open()).resolves.toEqual(previousMarker);
    await old.close();
    const next = await fixturePool(root);
    await expect(next.open()).resolves.toEqual(emptyProfile);
  });

  it("uses a new explicit opt-in for the same authenticated owner and host after recreation", async () => {
    const root = await newRoot();
    const grants = new Map<string, Grant>();
    const store = fixtureStore(grants);
    consent(store);
    const old = await fixturePool(root, { store });
    await expect(old.open(OWNER, "retained", true)).resolves.toEqual(emptyProfile);
    await old.close();
    expect(old.closes()).toBe(1);
    const next = await fixturePool(root, { store: fixtureStore(grants) });
    await expect(next.status()).resolves.toMatchObject({ state: "disconnected" });
    expect(next.starts()).toBe(0);
    await expect(next.open(OWNER, "retained")).resolves.toEqual(previousMarker);
    expect(next.starts()).toBe(1);
  });

  it("does not reopen another owner or host profile, or start without opt-in or storage", async () => {
    const root = await newRoot();
    const store = fixtureStore();
    consent(store);
    const old = await fixturePool(root, { store });
    await old.open(OWNER, "retained", true);
    await old.close();
    const other = await fixturePool(root, { store });
    await expect(other.open(OTHER_OWNER, "retained")).resolves.toEqual(missingProfile);
    await other.close();
    const otherHost = await fixturePool(root, { store, host: OTHER_HOST });
    await expect(otherHost.open(OWNER, "retained")).resolves.toEqual(missingProfile);
    const noOptIn = await fixturePool(root, { store: fixtureStore() });
    await expect(noOptIn.open(OWNER, "retained")).resolves.toEqual(missingProfile);
    await noOptIn.close();
    const disabled = await fixturePool(root);
    await expect(disabled.open(OWNER, "retained")).resolves.toEqual(missingProfile);
    expect([other.starts(), otherHost.starts(), noOptIn.starts(), disabled.starts()]).toEqual([0, 0, 0, 0]);
  });

  it("fails closed on expired consent or unavailable metadata", async () => {
    const root = await newRoot();
    const store = fixtureStore();
    consent(store, OWNER, HOST, 1001);
    const old = await fixturePool(root, { store, now: () => 1000 });
    await old.open(OWNER, "retained", true);
    await old.close();
    const next = await fixturePool(root, { store, now: () => 1001 });
    await expect(next.open(OWNER, "retained")).resolves.toEqual(missingProfile);
    await next.close();
    const broken = await fixturePool(root, { store: { read() { throw new Error("fixture read unavailable"); }, write() {} } });
    await expect(broken.open(OWNER, "retained")).resolves.toEqual(missingProfile);
    expect([next.starts(), broken.starts()]).toEqual([0, 0]);
  });

  it.each([true, false])("denies reuse before cleanup and reports its result (cleanup succeeds: %s)", async (purgeWorks) => {
    const root = await newRoot();
    const store = fixtureStore();
    consent(store);
    consent(store, OTHER_OWNER);
    let revokedBeforePurge = false;
    let closedBeforePurge = false;
    const current = await fixturePool(root, { store, purge: async (profile) => {
      revokedBeforePurge = store.read(bindingKey(OWNER, HOST))?.revoked === true;
      closedBeforePurge = current.closes() === 1;
      if (!purgeWorks) throw new Error("fixture cleanup unavailable");
      await rm(profile, { recursive: true });
    } });
    await current.open(OWNER, "retained", true);
    await current.open(OTHER_OWNER, "retained", true);
    expect(await markerExists(retainedMarker(root))).toBe(true);
    await expect(current.revoke()).resolves.toBe(purgeWorks ? "purged" : "revoked-purge-pending");
    expect(current.closes()).toBe(1);
    expect(revokedBeforePurge).toBe(true);
    expect(closedBeforePurge).toBe(true);
    expect(await markerExists(retainedMarker(root))).toBe(!purgeWorks);
    await expect(current.open(OTHER_OWNER, "retained")).resolves.toEqual(previousMarker);
    expect(current.starts()).toBe(2);
    await current.close();
    const next = await fixturePool(root, { store });
    await expect(next.open(OWNER, "retained")).resolves.toEqual(missingProfile);
    expect(next.starts()).toBe(0);
  });

  it("rejects the old runtime epoch without opening the profile or a worker", async () => {
    const root = await newRoot();
    const store = fixtureStore();
    consent(store);
    const old = await fixturePool(root, { store, epoch: OLD_EPOCH });
    await expect(old.open(OWNER, "retained", true, OLD_EPOCH)).resolves.toEqual(emptyProfile);
    await old.close();
    const next = await fixturePool(root, { store });
    await expect(next.open(OWNER, "retained", false, OLD_EPOCH)).resolves.toEqual({ kind: "denied", code: "BROWSER_SESSION_STALE" });
    expect(next.starts()).toBe(0);
    await expect(next.open(OWNER, "retained")).resolves.toEqual(previousMarker);
  });
});
