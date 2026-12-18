import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { chromium } from "playwright";
import type { BrowserWorkerConfig } from "../../config/browser-worker-config.js";
import { DirectPlaywrightDriver } from "../../drivers/direct/direct-playwright-driver.js";
import { BrowserLegacyAutomationService } from "../../services/browser-legacy-automation-service.js";
import { NodeBrowserDependencyProbe } from "../../services/browser-readiness.js";

const directories: string[] = [];
const drivers: DirectPlaywrightDriver[] = [];

afterEach(async () => {
  await Promise.all(drivers.splice(0).map((driver) => driver.close()));
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 150,
      }),
    ),
  );
}, 30_000);

describe("DirectPlaywrightDriver", () => {
  it("streams the newest frame of a selected headless tab without bringing it forward", async () => {
    const driver = await createDriver();
    const first = (await driver.listTabs())[0]!;
    const page = driver.currentPage();
    await page.setContent('<button id="target">Before</button>');
    const initial = await driver.liveFrame(first.id!, 0);
    expect(initial).toMatchObject({
      seq: expect.any(Number),
      width: expect.any(Number),
      height: expect.any(Number),
    });
    expect(initial?.data.startsWith("/9j/")).toBe(true);
    await page.locator("#target").evaluate((element) => {
      element.textContent = "After";
    });
    const next = await driver.liveFrame(first.id!, initial!.seq);
    expect(next?.seq).toBeGreaterThan(initial!.seq);
    expect((await driver.listTabs())[0]?.current).toBe(true);
    await page.setViewportSize({ width: 640, height: 360 });
    const resized = await driver.liveFrame(first.id!, next!.seq);
    expect(resized).toMatchObject({ width: 640, height: 360 });
    await page.setViewportSize({ width: 1600, height: 900 });
    const scaled = await driver.liveFrame(first.id!, resized!.seq);
    expect(scaled).toMatchObject({ width: 1280, height: 720 });
    const secondTab = (await driver.newTab()).find((tab) => tab.current)!;
    await driver.currentPage().setContent("<main>Second tab</main>");
    const secondFrame = await driver.liveFrame(secondTab.id!, 0);
    expect(secondFrame?.data).not.toBe(scaled?.data);
    expect((await driver.liveFrame(first.id!, scaled!.seq))?.width).toBe(1280);
    await driver.closeTab(1);
    await expect(driver.liveFrame(secondTab.id!, 0)).rejects.toMatchObject({
      code: "STALE_TAB_ID",
    });
  }, 30_000);

  it("qualifies decoded JPEG pixels from one already-open sandboxed Chromium page", async () => {
    // The visual qualification must not inherit a weaker Chromium sandbox.
    // Keep all other options and the real project fixture; never retry launch
    // with the sandbox disabled if this local environment cannot provide it.
    const realLaunch = chromium.launchPersistentContext.bind(chromium);
    let launchesWithSandbox = 0;
    const sandboxedLaunch = jest.spyOn(chromium, "launchPersistentContext")
      .mockImplementation((profile, options) => {
        launchesWithSandbox++;
        return realLaunch(profile, { ...options, chromiumSandbox: true });
      });
    const driver = await createDriver().finally(() => sandboxedLaunch.mockRestore());
    expect(launchesWithSandbox).toBe(1);
    const page = driver.currentPage();
    const context = page.context();
    const tab = (await driver.listTabs()).find(candidate => candidate.current);
    if (!tab?.id) throw new Error("expected exactly the pre-existing fixture tab");
    const tabId = tab.id;
    expect(context.pages()).toEqual([page]);
    await page.setContent('<style>html,body{margin:0;width:100%;height:100%}</style><body style="background:#ef1522"></body>');

    async function paintedFrame(afterSeq: number, dominant: 0 | 2) {
      let seq = afterSeq;
      const deadline = performance.now() + 6_000;
      while (performance.now() < deadline) {
        const frame = await driver.liveFrame(tabId, seq);
        if (!frame) continue;
        expect(frame.seq).toBeGreaterThan(seq);
        seq = frame.seq;
        expect(frame.data.startsWith("/9j/")).toBe(true);
        // Decode entirely inside this synthetic Page, without adding an
        // element, writing a screenshot, or requesting an external resource.
        const rgb = await page.evaluate(async jpeg => {
          // These native APIs are available inside Page, not the Node test runner.
          type Bitmap = { readonly width: number; readonly height: number; close(): void };
          const browser = globalThis as typeof globalThis & {
            createImageBitmap(blob: Blob): Promise<Bitmap>;
            OffscreenCanvas: new (width: number, height: number) => {
              getContext(kind: "2d"): {
                drawImage(image: Bitmap, sx: number, sy: number, sw: number, sh: number,
                  dx: number, dy: number, dw: number, dh: number): void;
                getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
              } | null;
            };
          };
          const bytes = Uint8Array.from(atob(jpeg), char => char.charCodeAt(0));
          const image = await browser.createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
          try {
            const pixel = new browser.OffscreenCanvas(1, 1).getContext("2d");
            if (!pixel) throw new Error("fixture JPEG decoder unavailable");
            pixel.drawImage(image, Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1, 0, 0, 1, 1);
            return Array.from(pixel.getImageData(0, 0, 1, 1).data).slice(0, 3);
          } finally {
            image.close();
          }
        }, frame.data);
        if (rgb.length === 3 && rgb.every((value, index) => index === dominant ? value > 180 : value < 80)) {
          return frame;
        }
      }
      throw new Error("the expected synthetic paint did not reach the same tab's JPEG frames");
    }

    const before = await paintedFrame(0, 0);
    await page.evaluate(() => {
      const browser = globalThis as typeof globalThis & {
        document: { body: { style: { backgroundColor: string } } };
      };
      browser.document.body.style.backgroundColor = "#1122ee";
    });
    const after = await paintedFrame(before.seq, 2);
    expect(after.data).not.toBe(before.data);
    expect(driver.currentPage()).toBe(page);

    await expect(driver.liveFrame("fixture-tab-that-does-not-exist", 0)).rejects.toMatchObject({ code: "STALE_TAB_ID" });
    expect(context.pages()).toEqual([page]);
    expect((await driver.listTabs()).map(candidate => candidate.id)).toEqual([tabId]);
  }, 30_000);

  it("accepts human input on a real Chromium login fixture without retaining its diagnostics", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.route("https://manual-fixture.test/**", (route) => route.fulfill({
      contentType: "text/html",
      body: '<form id="login"><input id="password" type="password" aria-label="Password"><button>Sign in</button></form><script>document.getElementById("login").onsubmit=(e)=>{e.preventDefault();console.log("manual-fixture-secret-sentinel");document.body.innerHTML="<main>Signed in</main>"};</script>',
    }));
    await page.goto("https://manual-fixture.test/");
    const tab = (await driver.listTabs())[0]!;
    const manual = driver.beginViewerControl(tab.id!);
    const viewport = page.viewportSize()!;
    const field = (await page.locator("#password").boundingBox())!;
    await manual.input({ kind: "click", x: (field.x + field.width / 2) / viewport.width, y: (field.y + field.height / 2) / viewport.height });
    await manual.input({ kind: "text", text: "fixture-only-not-a-real-password" });
    expect(await page.locator("#password").inputValue()).toBe("fixture-only-not-a-real-password");
    await expect(manual.release()).rejects.toMatchObject({ code: "TASK_SUSPENDED" });
    await manual.input({ kind: "key", key: "Enter" });
    await expect(page.locator("main").textContent()).resolves.toBe("Signed in");
    expect((await driver.liveFrame(tab.id!, 0))?.data.startsWith("/9j/")).toBe(true);
    await manual.release();
    expect((await driver.readConsole({ level: "debug" })).text).not.toContain("manual-fixture-secret-sentinel");
    const snapshot = await driver.captureSemanticSnapshot({ forceFull: true });
    expect(snapshot.fullContent).toContain("Signed in");
    expect(snapshot.fullContent).not.toContain("fixture-only-not-a-real-password");
  }, 30_000);

  it("renders a virtual pointer after a headless click without intercepting the page", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent('<button id="target" onclick="document.body.dataset.clicked = \'yes\'">Target</button>');
    const snapshot = await driver.captureSemanticSnapshot({ forceFull: true });
    const targetRef = /\[ref=([^\]\s]+)\]/.exec(snapshot.fullContent)?.[1];
    expect(targetRef).toBeDefined();
    await driver.click({ target: targetRef! });
    const pointer = page.locator("#__mcp_v3_action_pointer__");
    await expect(pointer.isVisible()).resolves.toBe(true);
    await expect(pointer.getAttribute("style")).resolves.toContain("pointer-events:none");
    await expect(page.locator("body").getAttribute("data-clicked")).resolves.toBe("yes");
  });

  it("returns action state and indexes a named legacy frame natively", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    const frameHtml = encodeURIComponent(`
      <!doctype html>
      <html><body>
        <table role="presentation"><tr><td>Legacy LegacySite menu</td></tr></table>
        <input id="legacy-code" name="legacyCode" value="A-42">
        <button id="legacy-save" onclick="document.body.dataset.saved='yes'">Salvar legado</button>
      </body></html>
    `);
    await page.setContent(`
      <!doctype html>
      <html><body>
        <button id="increment" onclick="
          const status = document.getElementById('status');
          status.textContent = String(Number(status.textContent) + 1);
        ">Incrementar</button>
        <output id="status">0</output>
        <iframe id="legacy" src="data:text/html,${frameHtml}"></iframe>
      </body></html>
    `);
    await page.locator("#legacy").waitFor();
    await driver.resolveFramePath(["legacy"]);
    await page.evaluate(() => {
      console.log("direct-console-info");
      console.error("direct-console-error");
    });
    const debugConsole = await driver.readConsole({ level: "debug" });
    const errorConsole = await driver.readConsole({ level: "error" });
    expect(debugConsole.text).toContain("direct-console-info");
    expect(debugConsole.text).toContain("direct-console-error");
    expect(errorConsole.text).toContain("direct-console-error");
    expect(errorConsole.text).not.toContain("direct-console-info");

    const full = await driver.captureSemanticSnapshot({ forceFull: true });
    expect(full.update.kind).toBe("full");
    const ref = /\[ref=([^\]\s]+)\]/.exec(full.fullContent)?.[1];
    expect(ref).toBeDefined();

    await driver.click({ target: ref! });
    const changed = await driver.captureSemanticSnapshot({
      knownRevision: full.update.revision,
    });
    expect(["delta", "full"]).toContain(changed.update.kind);
    expect(changed.update.revision).toBeGreaterThan(full.update.revision);

    const legacy = new BrowserLegacyAutomationService({ driver });
    const profile = await legacy.profilePage({ tabId: "tab-direct" });
    expect(profile.result.signals.frames).toBeGreaterThanOrEqual(1);
    expect(profile.result.profile).not.toBe("modern");

    const index = await legacy.domIndex({
      tabId: "tab-direct",
      framePath: ["legacy"],
      query: "legacy",
      limit: 20,
    });
    expect(index.result.framePath).toEqual(["legacy"]);
    expect(index.result.items.some((item) => item.id === "legacy-code")).toBe(
      true,
    );
    expect(
      index.result.items.every(
        (item) => item.framePath.join("/") === "legacy",
      ),
    ).toBe(true);
  }, 30_000);

  it("detects zero usable pages and recreates a page in the existing context", async () => {
    const driver = await createDriver();
    expect(driver.hasUsablePage()).toBe(true);

    await driver.currentPage().close();
    expect(driver.isConnected()).toBe(true);
    expect(driver.hasUsablePage()).toBe(false);

    const tabs = await driver.newTab();
    expect(tabs).toHaveLength(1);
    expect(driver.hasUsablePage()).toBe(true);
  }, 30_000);

  it("performs exactly one credential submit and recognizes the authenticated session", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`
      <!doctype html>
      <html><body>
        <script>window.submitCount = 0;</script>
        <form id="login" onsubmit="
          event.preventDefault();
          window.submitCount += 1;
          const user = document.getElementById('username').value;
          const password = document.getElementById('password').value;
          if (user === 'reader' && password === 'secret-value') {
            this.remove();
            document.body.dataset.authenticated = 'true';
          } else {
            document.getElementById('error').textContent = 'Usuário ou senha inválidos';
          }
        ">
          <input id="username" autocomplete="username">
          <input id="password" type="password" autocomplete="current-password">
          <button type="submit">Entrar</button>
          <div id="error"></div>
        </form>
      </body></html>
    `);

    await expect(driver.inspectAuthenticationState()).resolves.toEqual({
      state: "login-required",
    });
    await expect(driver.authenticateWithCredential(
      {
        username: Buffer.from("reader", "utf8"),
        password: Buffer.from("secret-value", "utf8"),
      },
      { timeoutMs: 5_000 },
    )).resolves.toEqual({ status: "performed" });
    await expect(page.evaluate<number>("window.submitCount"))
      .resolves.toBe(1);
    await expect(driver.inspectAuthenticationState()).resolves.toEqual({
      state: "authenticated",
    });
    await expect(driver.listNetwork()).resolves.toMatchObject({ text: "" });
    await expect(driver.readConsole()).resolves.toMatchObject({ text: "" });
  }, 30_000);

  it("cleans diagnostic suppression after an ambiguous submit failure", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`
      <!doctype html>
      <html><body>
        <form>
          <input autocomplete="username">
          <input type="password">
          <button type="submit" disabled>Entrar</button>
        </form>
      </body></html>
    `);

    await expect(driver.authenticateWithCredential(
      {
        username: Buffer.from("reader", "utf8"),
        password: Buffer.from("secret-value", "utf8"),
      },
      { timeoutMs: 10_000 },
    )).resolves.toEqual({
      status: "failed",
      reason: "submit-outcome-unknown",
    });
    await page.evaluate(() => console.info("diagnostics-restored"));
    await expect(driver.readConsole()).resolves.toMatchObject({
      text: expect.stringContaining("diagnostics-restored"),
    });
  }, 60_000);

  it("returns interaction-required without submitting when an MFA field is present", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`
      <!doctype html>
      <html><body>
        <script>window.submitCount = 0;</script>
        <form onsubmit="event.preventDefault(); window.submitCount += 1;">
          <input autocomplete="username">
          <input type="password">
          <input autocomplete="one-time-code">
          <button type="submit">Entrar</button>
        </form>
      </body></html>
    `);

    await expect(driver.inspectAuthenticationState()).resolves.toEqual({
      state: "interaction-required",
      reason: "mfa-or-captcha",
    });
    await expect(driver.authenticateWithCredential(
      {
        username: Buffer.from("reader", "utf8"),
        password: Buffer.from("secret-value", "utf8"),
      },
      { timeoutMs: 5_000 },
    )).resolves.toEqual({
      status: "interaction-required",
      reason: "mfa-or-captcha",
    });
    await expect(page.evaluate<number>("window.submitCount"))
      .resolves.toBe(0);
  }, 30_000);

  it("waits for delayed main-document hydration before reporting a stable page", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`
      <!doctype html>
      <html><body>
        <main id="content">loading</main>
        <script>
          setTimeout(() => {
            document.getElementById("content").textContent = "hydrated content";
          }, 250);
        </script>
      </body></html>
    `);

    const stabilized = await driver.stabilizePage({ timeoutMs: 1_500 });

    expect(stabilized.status).toBe("stable");
    await expect(page.locator("#content").innerText()).resolves.toBe("hydrated content");
  }, 30_000);

  it("waits for an explicitly targeted frame to become stable", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`<iframe name="late-frame"></iframe>`);
    const frame = page.frames().find((candidate) => candidate.name() === "late-frame");
    if (!frame) throw new Error("Expected late-frame.");
    await frame.setContent(`
      <!doctype html>
      <html><body>
        <div id="frame-content">loading</div>
        <script>
          setTimeout(() => {
            document.getElementById("frame-content").textContent = "frame hydrated";
          }, 250);
        </script>
      </body></html>
    `);

    const stabilized = await driver.stabilizeFrame("late-frame", { timeoutMs: 1_500 });

    expect(stabilized.status).toBe("stable");
    await expect(frame.locator("#frame-content").innerText()).resolves.toBe("frame hydrated");
  }, 30_000);

  it("recognizes only semantic rel=next as an automatic pagination signal", async () => {
    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`
      <!doctype html>
      <html><body>
        <a href="https://example.test/page/2">Next</a>
      </body></html>
    `);

    await expect(driver.probeExtraction("text")).resolves.not.toHaveProperty("nextUrl");

    await page.setContent(`
      <!doctype html>
      <html><body>
        <a rel="next" href="https://example.test/page/2">Continue</a>
      </body></html>
    `);

    await expect(driver.probeExtraction("text")).resolves.toMatchObject({
      nextUrl: "https://example.test/page/2",
    });
  }, 30_000);
  it("records a persistent-context page through CDP screencast", async () => {
    const ffmpegAvailable = await new NodeBrowserDependencyProbe()
      .isFfmpegAvailable();
    expect(ffmpegAvailable).toBe(true);

    const driver = await createDriver();
    const page = driver.currentPage();
    await page.setContent(`
      <!doctype html>
      <html><body><div id="frame">frame-0</div></body></html>
    `);
    const started = await driver.startVideo({
      filename: "direct-screencast.webm",
      width: 640,
      height: 360,
    });
    for (let index = 1; index <= 5; index += 1) {
      await page.locator("#frame").evaluate(
        `(element) => { element.textContent = "frame-${index}"; element.style.marginLeft = "${index * 10}px"; }`,
      );
      await page.waitForTimeout(80);
    }
    const artifact = await driver.stopVideo();

    expect(artifact.kind).toBe("video");
    expect(artifact.path).toBe(started.path);
    expect(artifact.sizeBytes).toBeGreaterThan(0);
  }, 30_000);
});

async function createDriver(): Promise<DirectPlaywrightDriver> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "direct-playwright-driver-"),
  );
  directories.push(directory);
  const driver = new DirectPlaywrightDriver(makeConfig(directory));
  drivers.push(driver);
  await driver.connect();
  return driver;
}

function makeConfig(directory: string): BrowserWorkerConfig {
  return {
    host: "127.0.0.1",
    port: 3350,
    token: "x".repeat(32),
    mode: "interactive",
    profileMode: "persistent",
    browserChannel: "chromium",
    headless: true,
    userDataDirectory: path.join(directory, "private", "chrome-profile"),
    maxPayloadBytes: 4 * 1024 * 1024,
    maxOwnedTabs: 8,
    maxConcurrentTabs: 4,
    runtimeDirectory: directory,
    privateDirectory: path.join(directory, "private"),
    primaryPrivateSiteUrl: new URL("https://dev-private.example.test/app"),
    connectTimeoutMs: 30_000,
    operationTimeoutMs: 30_000,
    actionTimeoutMs: 5_000,
    navigationTimeoutMs: 10_000,
    outputMaxBytes: 64 * 1024 * 1024,
    diagnosticTimeoutMs: 30_000,
    diagnosticRetentionMs: 60_000,
    diagnosticMaxArtifacts: 20,
    diagnosticMaxEntries: 100,
  };
}
