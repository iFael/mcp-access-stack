import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { chromium } from "playwright";
import { BrowserNetworkGuardProxy } from "../../drivers/direct/browser-network-guard-proxy.js";
import { loadBrowserWorkerConfig } from "../../config/browser-worker-config.js";
import type { Vm2ProfileSlotInspection } from "../../services/vm2-profile-slot.js";

// Only the already-verified supervisor slot is synthetic. The profile
// checker has its own POSIX suite; mapping of root UID in a test namespace
// must not be used to weaken its production authority checks.
const inspectVm2ProfileSlot = jest.fn<() => Promise<Vm2ProfileSlotInspection>>();
jest.unstable_mockModule("../../services/vm2-profile-slot.js", () => ({ inspectVm2ProfileSlot }));
const { createVm2SnapChromiumProvider } = await import("../../drivers/direct/vm2-snap-chromium-provider.js");
const { DirectPlaywrightDriver } = await import("../../drivers/direct/direct-playwright-driver.js");

const directories: string[] = [];
const drivers: Array<InstanceType<typeof DirectPlaywrightDriver>> = [];
afterEach(async () => {
  jest.restoreAllMocks();
  inspectVm2ProfileSlot.mockReset();
  await Promise.all(drivers.splice(0).map(driver => driver.close()));
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("VM2 Snap Chromium provider", () => {
  const binding = { ownerScope: "user:fixture-owner", slotId: "vm2-fixture" };
  const pin = { snapId: "a".repeat(32), revision: "3620", version: "159.0.8154.107" };
  const installed = { ...pin, name: "chromium", publisher: "canonical", confinement: "strict", active: true };

  async function profileFixture() {
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), "vm2-snap-slot-"));
    directories.push(stateRoot);
    const privateDirectory = path.join(stateRoot, "private");
    const userDataDirectory = path.join(privateDirectory, "chromium");
    const config = loadBrowserWorkerConfig({
      BROWSER_WORKER_PRIVATE_DIR: privateDirectory, BROWSER_WORKER_USER_DATA_DIR: userDataDirectory,
      BROWSER_WORKER_RUNTIME_DIR: path.join(stateRoot, "runtime"), BROWSER_WORKER_TOKEN: "x".repeat(32),
      BROWSER_WORKER_HEADLESS: "true",
    });
    inspectVm2ProfileSlot.mockResolvedValue({ status: "supervisor-required", privateDirectory, userDataDirectory });
    return { config, userDataDirectory, provisioned: { stateRoot, ...binding } };
  }

  it("does not launch when the deployment pin or exclusive profile lease no longer matches", async () => {
    const slot = await profileFixture();
    const readInstalled = jest.fn(async () => ({ ...installed, revision: "4000" }));
    const makeProvider = (locked: boolean) => createVm2SnapChromiumProvider({
      provisioned: slot.provisioned, binding, pin, lifetime: new AbortController().signal, requestReap: () => {}, holdsProfileLock: () => locked,
      readInstalled, observeLaunched: async () => null,
    });
    const driver = new DirectPlaywrightDriver(slot.config, "browser-only", makeProvider(true));
    const unlocked = new DirectPlaywrightDriver(slot.config, "browser-only", makeProvider(false));
    drivers.push(driver, unlocked);
    const launch = jest.spyOn(chromium, "launchPersistentContext")
      .mockRejectedValue(new Error("must not launch Chromium"));
    await expect(driver.connect()).rejects.toThrow("VM2 Chromium Snap is not the pinned active installation");
    await expect(unlocked.connect()).rejects.toThrow("VM2 Chromium Snap profile is not the locked provisioned slot");
    expect(readInstalled).toHaveBeenCalledTimes(1);
    expect(launch).not.toHaveBeenCalled();
  });

  it("uses the confined launch path with sandbox and closes an unproven instance before it is visible", async () => {
    const slot = await profileFixture();
    const close = jest.fn(async () => {});
    const pages = jest.fn(() => []);
    const route = jest.fn(async () => {});
    const instance = { close, pages, route } as unknown as Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
    const observeLaunched = jest.fn<Parameters<typeof createVm2SnapChromiumProvider>[0]["observeLaunched"]>(
      async () => ({ ...installed, sandboxed: true, revision: "4000", userDataDirectory: slot.userDataDirectory }),
    );
    const provider = createVm2SnapChromiumProvider({
      provisioned: slot.provisioned, binding, pin, lifetime: new AbortController().signal, requestReap: () => {}, holdsProfileLock: () => true,
      readInstalled: async () => installed, observeLaunched,
    });
    expect(() => new DirectPlaywrightDriver(slot.config, "default", provider)).toThrow();
    const driver = new DirectPlaywrightDriver(slot.config, "browser-only", provider);
    drivers.push(driver);
    const launch = jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(instance);
    await expect(driver.connect()).rejects.toThrow("VM2 Chromium Snap process was not attested");
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(slot.userDataDirectory, expect.objectContaining({
      executablePath: "/snap/bin/chromium",
      chromiumSandbox: true,
      serviceWorkers: "block",
      proxy: expect.objectContaining({ server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u) }),
    }));
    expect(observeLaunched).toHaveBeenCalledWith(instance, expect.any(AbortSignal));
    expect(close).toHaveBeenCalledTimes(1);
    expect(pages).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
  });
  it("bounds a stalled installed probe before starting Chromium", async () => {
    const slot = await profileFixture();
    const readInstalled = jest.fn(() => new Promise<null>(() => {}));
    const requestReap = jest.fn<() => void>();
    const provider = createVm2SnapChromiumProvider({
      provisioned: slot.provisioned, binding, pin, lifetime: new AbortController().signal,
      requestReap, holdsProfileLock: () => true, readInstalled, observeLaunched: async () => null,
    });
    const driver = new DirectPlaywrightDriver({ ...slot.config, connectTimeoutMs: 35 }, "browser-only", provider);
    drivers.push(driver);
    const launch = jest.spyOn(chromium, "launchPersistentContext")
      .mockRejectedValue(new Error("must not launch Chromium"));
    await expect(driver.connect()).rejects.toThrow();
    expect(readInstalled).toHaveBeenCalledTimes(1);
    expect(launch).not.toHaveBeenCalled();
    expect(requestReap).not.toHaveBeenCalled();
  });

  it("cancels a stalled observation on close, stops quarantine independently of a hung browser close, and never reopens", async () => {
    const slot = await profileFixture();
    const close = jest.fn(() => new Promise<void>(() => {}));
    const pages = jest.fn(() => []);
    const route = jest.fn(async () => {});
    const instance = { close, pages, route } as unknown as Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
    const launch = jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(instance);
    const proxyStop = jest.spyOn(BrowserNetworkGuardProxy.prototype, "stop");
    const open = Promise.withResolvers<void>();
    const proof = Promise.withResolvers<typeof installed & { sandboxed: boolean; userDataDirectory: string }>();
    const requestReap = jest.fn<() => void>();
    let observationSignal: AbortSignal | undefined;
    const provider = createVm2SnapChromiumProvider({
      provisioned: slot.provisioned, binding, pin, lifetime: new AbortController().signal,
      holdsProfileLock: () => true, requestReap, readInstalled: async () => installed,
      observeLaunched: (_instance, signal) => { observationSignal = signal; open.resolve(); return proof.promise; },
    });
    const driver = new DirectPlaywrightDriver(slot.config, "browser-only", provider);
    drivers.push(driver);
    const pending = expect(driver.connect()).rejects.toThrow();
    await open.promise;
    await driver.close();
    await pending;
    expect(observationSignal?.aborted).toBe(true);
    expect(proxyStop).toHaveBeenCalled();
    expect(requestReap).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    proof.resolve({ ...installed, sandboxed: true, userDataDirectory: slot.userDataDirectory });
    await expect(driver.connect()).rejects.toThrow();
    expect(driver.isConnected()).toBe(false);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(pages).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
  }, 8_000);

  it("closes a launch that resolves only after its startup was cancelled", async () => {
    const slot = await profileFixture();
    const enteredLaunch = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const pendingLaunch = Promise.withResolvers<Awaited<ReturnType<typeof chromium.launchPersistentContext>>>();
    const close = jest.fn(async () => { disposed.resolve(); });
    const pages = jest.fn(() => []);
    const instance = { close, pages } as unknown as Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
    const requestReap = jest.fn<() => void>();
    const observeLaunched = jest.fn(async () => null);
    const provider = createVm2SnapChromiumProvider({
      provisioned: slot.provisioned, binding, pin, lifetime: new AbortController().signal,
      holdsProfileLock: () => true, requestReap, readInstalled: async () => installed, observeLaunched,
    });
    const driver = new DirectPlaywrightDriver(slot.config, "browser-only", provider);
    drivers.push(driver);
    const launch = jest.spyOn(chromium, "launchPersistentContext").mockImplementation(() => {
      enteredLaunch.resolve();
      return pendingLaunch.promise;
    });
    const pending = expect(driver.connect()).rejects.toThrow();
    await enteredLaunch.promise;
    await driver.close();
    await pending;
    expect(requestReap).toHaveBeenCalledTimes(1);
    pendingLaunch.resolve(instance);
    await disposed.promise;
    expect(launch).toHaveBeenCalledTimes(1);
    expect(observeLaunched).not.toHaveBeenCalled();
    expect(pages).not.toHaveBeenCalled();
    expect(driver.isConnected()).toBe(false);
  });

});
