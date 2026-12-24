import { describe, expect, it } from "@jest/globals";
import { isNativeBrowserProviderToolCall } from "@mcp-access-stack/edge-protocol/browser-provider-tools";
import { encodeNativeBrowserRelayEnvelope, prepareNativeBrowserProviderRequest, runNativeBrowserProvider } from "../src/control-plane/browser-native-provider.js";

const runtimeId = "rt_4b46ac28-5b15-4c70-9093-982ef52520fe";
const browserEpoch = "ec1bbb21-481a-4dbd-a8b2-feb96694b626";
const rpc = (name: string, args: Record<string, unknown> = {}) =>
  ({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name, arguments: args } });

describe("native Browser provider relay", () => {
  it("keeps oversized serialized requests off the native WebSocket", () => {
    const envelope = {
      type: "http-request",
      protocolVersion: 3,
      requestId: "984ad58a-92c7-48c8-8ab0-02ca29c64562",
      method: "POST",
      path: "/mcp",
      headers: { "mcp-session-id": "existing-native-session" },
      body: "",
      principal: { ownerScope: "owner", userId: "fixture-owner", subject: "fixture-owner", scopes: ["workspaces:read"] },
    };
    const bytes = (entry: typeof envelope) => new TextEncoder().encode(JSON.stringify(entry)).byteLength;
    const body = "a".repeat(4096 - bytes(envelope) - 2);
    const atLimit = { ...envelope, body: body + "é" };
    const aboveLimit = { ...atLimit, body: body + "éa" };
    expect(bytes(atLimit)).toBe(4096);
    expect(bytes(aboveLimit)).toBe(4097);
    expect(encodeNativeBrowserRelayEnvelope(atLimit)).toBe(JSON.stringify(atLimit));
    expect(encodeNativeBrowserRelayEnvelope(aboveLimit)).toBeNull();
  });

  it("forwards the existing normalized call once and correlates the same target both times", async () => {
    let checks = 0;
    let sends = 0;
    const body = rpc("browser_open", { runtimeId, url: "https://example.org/", reusable: true });
    const result = await runNativeBrowserProvider({ body, runtimeId, browserEpoch, defaultTaskId: "task-native",
      signal: new AbortController().signal, target: { runtimeId, browserEpoch, check: async () => ++checks <= 2 },
      async send(wire) {
        sends++;
        expect(JSON.parse(wire)).toEqual(rpc("browser_open", {
          url: "https://example.org/", reusable: true, taskId: "task-native",
        }));
        return "native reply";
      } });
    expect(result).toBe("native reply");
    expect({ sends, checks }).toEqual({ sends: 1, checks: 2 });
  });
  it("does not dispatch a mismatched or revoked target, and hides a late response after revocation", async () => {
    const body = rpc("browser_click", { tabId: "tab-owner", ref: "ref" });
    let live = true;
    let sends = 0;
    const input = { body, runtimeId, browserEpoch, signal: new AbortController().signal,
      target: { runtimeId, browserEpoch, check: async () => live },
      async send() { sends++; live = false; return "revoked"; } };
    expect(await runNativeBrowserProvider({ ...input, browserEpoch: "different" })).toBeNull();
    expect(sends).toBe(0);
    expect(await runNativeBrowserProvider(input)).toBeNull();
    expect(sends).toBe(1);
    expect(await runNativeBrowserProvider(input)).toBeNull();
    expect(sends).toBe(1);
  });
  it("uses an explicit native browser-only allowlist rather than a tool prefix or old site mode", () => {
    for (const name of ["browser_unknown", "browser_upload", "browser_download", "browser_pdf", "browser_evaluate",
      "run_command", "read_file"]) expect(isNativeBrowserProviderToolCall(JSON.stringify(rpc(name)))).toBe(false);
    for (const name of ["browser_screenshot", "browser_fill", "browser_form_input", "browser_type",
      "browser_press", "browser_dialog", "browser_sequence", "browser_frame_sequence", "browser_drag"]) {
      // The shared boundary admits these existing methods; their native
      // schemas and confirmation evidence remain enforced in BrowserExecutor.
      expect(isNativeBrowserProviderToolCall(JSON.stringify(rpc(name)))).toBe(true);
    }
    expect(isNativeBrowserProviderToolCall(JSON.stringify(rpc("browser_finish_task", { pause: true })))).toBe(false);
    expect(isNativeBrowserProviderToolCall(JSON.stringify(rpc("browser_finish_task", { keepOpen: true })))).toBe(false);
    expect(isNativeBrowserProviderToolCall(JSON.stringify([rpc("browser_tabs")]))).toBe(false);
    expect(isNativeBrowserProviderToolCall(JSON.stringify(rpc("browser_tabs")).replace('"id":42','"id":11,"id":42'))).toBe(false);
    expect(prepareNativeBrowserProviderRequest(rpc("browser_open", { runtimeId, browserMode: "browser-only", siteId: "fixture" }), runtimeId)).toBeNull();
    expect(prepareNativeBrowserProviderRequest(rpc("browser_open", { runtimeId, deviceId: "other-device", url: "https://example.org/" }), runtimeId)).toBeNull();
    expect(prepareNativeBrowserProviderRequest(rpc("browser_open", { runtimeId, url: "file:///tmp/example" }), runtimeId)).toBeNull();
  });
});
