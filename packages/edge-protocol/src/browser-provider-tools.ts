/** Shared fail-closed RPC surface of the dedicated native browser provider.
 * Host selection and owner proof happen separately; these are existing MCP
 * methods, not a general-purpose connection to a Companion or the VM. */
export const NATIVE_BROWSER_PROVIDER_TOOLS = [
  "browser_open", "browser_tabs", "browser_select_tab", "browser_viewport", "browser_dialog",
  "browser_navigate", "browser_go_back", "browser_go_forward", "browser_navigate_path",
  "browser_snapshot", "browser_find", "browser_extract", "browser_frame_extract",
  "browser_click", "browser_hover", "browser_drag", "browser_scroll",
  "browser_fill", "browser_form_input", "browser_type", "browser_press",
  "browser_wait", "browser_sequence", "browser_frame_click", "browser_frame_fill", "browser_frame_sequence",
  "browser_profile_page", "browser_dom_index", "browser_screenshot", "browser_console", "browser_network",
  "browser_close_tab", "browser_finish_task",
] as const;

export type NativeBrowserProviderTool = (typeof NATIVE_BROWSER_PROVIDER_TOOLS)[number];

export function isNativeBrowserProviderTool(name: unknown): name is NativeBrowserProviderTool {
  return typeof name === "string" && NATIVE_BROWSER_PROVIDER_TOOLS.some(tool => tool === name);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function fields(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

/** The Edge emits one canonical JSON-RPC call, removing all routing selectors
 * before forwarding. Native tool-specific schemas remain authoritative. */
export function isNativeBrowserProviderToolCall(body: string): boolean {
  if (typeof body !== "string" || body.length < 2 || body.length > 262_144) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!record(parsed) || JSON.stringify(parsed) !== body ||
        !fields(parsed, ["jsonrpc", "id", "method", "params"]) ||
        parsed.jsonrpc !== "2.0" || parsed.method !== "tools/call" ||
        !(typeof parsed.id === "string" && parsed.id.length > 0 && parsed.id.length <= 128 ||
          typeof parsed.id === "number" && Number.isSafeInteger(parsed.id) && parsed.id >= 0) ||
        !record(parsed.params) || !fields(parsed.params, ["name", "arguments"], ["_meta"]) ||
        (Object.hasOwn(parsed.params, "_meta") && !record(parsed.params._meta)) ||
        !isNativeBrowserProviderTool(parsed.params.name) || !record(parsed.params.arguments)) return false;
    const args = parsed.params.arguments;
    return !["runtimeId", "deviceId", "workspaceId", "ownerUserId"].some(key => Object.hasOwn(args, key)) &&
      (args.browserMode === undefined || parsed.params.name === "browser_open" && args.browserMode === "personal") &&
      !(parsed.params.name === "browser_finish_task" && (args.keepOpen === true || args.pause === true));
  } catch { return false; }
}
