import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "@jest/globals";

// The existing dedicated Linux job opts in and checks this exact nominal case.
// The proof itself uses Node's native loader, never the Jest resolver.
const sandboxedChromiumTest = process.env.MCP_REQUIRE_SANDBOXED_NATIVE_TAB_GROUP === "1" ? it : it.skip;
sandboxedChromiumTest("creates and reuses one real Chromium tab group and observes a tab leaving it", async () => {
  const runner = fileURLToPath(new URL("./browser-only-native-tab-group-artifact.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [runner], {
    // Do not inherit NODE_OPTIONS, NODE_PATH, or any secrets from the runner.
    env: { PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: "0" },
    timeout: 60_000,
  });
  expect(stdout.trim()).toBe("Staged Browser Worker dist: sandboxed native group, navigation, revocation, and DNR document boundary PASS");
}, 65_000);
