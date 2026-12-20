import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "@jest/globals";
import { renderBrowserOnlyWatchPage } from "../src/control-plane/browser-only-viewer-watch-page.js";

it("ships exactly the browser bundle of the tested wire client and never renders controls", async () => {
  const build = fileURLToPath(new URL("../../../tooling/release/build-browser-only-viewer.mjs", import.meta.url));
  const expected = await readFile(new URL("../src/control-plane/browser-only-viewer-browser-bundle.ts", import.meta.url), "utf8");
  const actual = await promisify(execFile)(process.execPath, [build], { timeout: 30_000 });
  expect(actual.stdout).toBe(expected);
  const ready = renderBrowserOnlyWatchPage(true);
  const readyHtml = await ready.text();
  expect(ready.headers.get("content-security-policy")).toMatch(/script-src 'nonce-[^']+'/u);
  expect(readyHtml).toContain("vm2-image");
  expect(readyHtml).toContain("Ao vivo");
  expect(readyHtml).not.toMatch(/Assumir controle|viewer-control|owner_password|<script[^>]*src=/u);

  const login = renderBrowserOnlyWatchPage(false);
  const loginHtml = await login.text();
  expect(loginHtml).toContain('name="action" value="watch"');
  expect(loginHtml).toContain('name="owner_password"');
  expect(loginHtml).not.toContain("vm2-image");
  expect(login.headers.get("referrer-policy")).toBe("same-origin");
}, 55_000);
