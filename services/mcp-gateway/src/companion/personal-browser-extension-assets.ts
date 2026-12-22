import { HANDOFF_EXTENSION_VERSION, HANDOFF_SECURE_CHANNEL_SCRIPT, HANDOFF_SECURE_CHANNEL_HTML, HANDOFF_WORKER_SOURCE } from "./personal-browser-secret-handoff-assets.js";
import { browserDangerousActionClassifierSource } from "@vs-code-gpt/shared";
import { PERSONAL_DOM_SETTLE_SOURCE } from "./personal-browser-dom-settle-assets.js";
import { summarizeCdpAccessibility } from "./personal-browser-accessibility.js";
import { cloudPublicOrigin, cloudTabRules, CLOUD_NATIVE_OPERATIONS, CLOUD_NATIVE_RULESET,
  cloudNativeRules, CLOUD_NATIVE_WORKER_SOURCE, stampCloudViewerJpeg } from "./personal-browser-cloud-policy.js";

export interface PersonalBrowserExtensionAssets {
  manifest: string;
  serviceWorker: string;
  secureChannelHtml: string;
  secureChannelScript: string;
  cloudNetworkRules?: string;
}

export function sanitizePersonalDiagnosticText(value: string, maxChars = 8_000): string {
  return value.slice(0, maxChars)
    .replace(/(authorization\s*[:=]\s*)(?:bearer|basic)\s+[^\s,;]+/gi, "$1[redacted]")
    .replace(/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/((?:x-)?api-key\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/([?&](?:access_?token|token|api_?key|secret|session|password)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/("(?:access_?token|token|apiKey|api_key|secret|password|cookie|authorization)"\s*:\s*")[^"]*(")/gi, "$1[redacted]$2")
    .replace(/((?:access_?token|token|api_?key|secret|password)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
}

export const PERSONAL_BROWSER_PROTOCOL_VERSION = 1;
export const PERSONAL_BROWSER_EXTENSION_VERSION = HANDOFF_EXTENSION_VERSION;
export const PERSONAL_BROWSER_REQUIRED_CAPABILITIES = [
  "tabs", "open", "navigate", "snapshot", "click", "fill", "press", "closeTab", "finishTask",
] as const;

export const PERSONAL_BROWSER_MUTATING_OPERATIONS = [
  "open", "selectTab", "dialog", "viewport", "upload", "download", "navigate", "snapshot", "screenshot", "console", "networkList", "pdf",
  "videoStart", "videoStop", "evaluate", "click", "hover", "drag", "scroll", "fill", "formInput", "type", "press", "sequence", "frameClick", "frameFill", "frameSequence", "navigatePath",
  "goBack", "goForward", "closeTab", "finishTask",
] as const;

export const PERSONAL_BROWSER_CAPABILITIES = [
  "tabs",
  "selectTab",
  "dialog",
  "viewport",
  "upload",
  "download",
  "open",
  "navigate",
  "snapshot",
  "evaluate",
  "click",
  "hover",
  "drag",
  "scroll",
  "fill",
  "formInput",
  "type",
  "press",
  "wait",
  "extract",
  "frameExtract",
  "frameClick",
  "frameFill",
  "profilePage",
  "domIndex",
  "frameSequence",
  "navigatePath",
  "sequence",
  "screenshot",
  "console",
  "networkList",
  "networkInspect",
  "pdf",
  "videoStart",
  "videoStop",
  "goBack",
  "goForward",
  "tabGroups",
  "guardedActionsV1",
  "clickPostconditionV1",
  "chromeConfirmationV1",
  "snapshotRevisionV1",
  "frameSequenceMutationsV1",
  "legacyPixelInspectionV1",
  "openShadowDomV1",
  "cdpAccessibilityV1",
  "closeTab",
  "finishTask",
  "groupSharingV1",
  "sharedScriptAccessV1",
  "pauseTaskV1",
  "taskMessagesV1",
  "chatWakeV2",
] as const;

export function buildPersonalBrowserExtensionAssets(
  token: string,
  port: number,
  blockedPrivateOrigins: readonly string[] = [],
  cloudExtensionKey?: string,
  cloudExtensionId?: string,
  cloudPublicSubresources = false,
): PersonalBrowserExtensionAssets {
  const cloudMode = cloudExtensionKey !== undefined;
  const manifest = JSON.stringify({
    manifest_version: 3,
    ...(cloudMode ? {key:cloudExtensionKey} : {}),
    name: "MCP V3 Personal Browser",
    version: PERSONAL_BROWSER_EXTENSION_VERSION,
    description: "Connects explicitly MCP-owned tabs in your personal Chrome profile to MCP V3.",
    minimum_chrome_version: "116",
    permissions: ["tabs", "scripting", "storage", "debugger", "downloads", "tabGroups", "webNavigation", "notifications",
      "declarativeNetRequest", "alarms", "contextMenus"],
    host_permissions: ["http://*/*", "https://*/*"],
    // File access is optional and requested only by an explicit toolbar gesture.
    ...(cloudMode ? { declarative_net_request: { rule_resources: [{ id: CLOUD_NATIVE_RULESET,
      enabled: true, path: "cloud-network-rules.json" }] } } : { optional_host_permissions: ["file:///*"] }),
    background: { service_worker: "service-worker.js" },
    action: { default_title: "MCP V3 — compartilhar aba e permitir consultas e JavaScript neste site; clicar novamente revoga" },
    ...(!cloudMode ? { options_page: "secret-provision.html",
      commands: { "fill-mcp-preparation-secret": { suggested_key: { default: "Ctrl+Shift+8" }, description: "Fill the focused MCP prepare-secret field without showing its value" } } } : {}),
    // Chrome fetches a notification's data: icon under this policy; without
    // data: every chrome.notifications.create call fails.
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'self'; connect-src 'self' data: ws://127.0.0.1:" + port,
    },
  }, null, 2) + "\n";

  const serviceWorker = `"use strict";

const BRIDGE_TOKEN = ${JSON.stringify(token)};
const BRIDGE_PORT = ${port};
const BRIDGE_URL = "ws://127.0.0.1:" + BRIDGE_PORT + "/?token=" + encodeURIComponent(BRIDGE_TOKEN);
const PROTOCOL_VERSION = ${PERSONAL_BROWSER_PROTOCOL_VERSION};
const EXTENSION_VERSION = ${JSON.stringify(PERSONAL_BROWSER_EXTENSION_VERSION)};
const CAPABILITIES = ${JSON.stringify(PERSONAL_BROWSER_CAPABILITIES)};
const summarizeCdpAccessibility = (${summarizeCdpAccessibility.toString()});
${browserDangerousActionClassifierSource()}
const sanitizePersonalDiagnosticText = (${sanitizePersonalDiagnosticText.toString()});
const BLOCKED_PRIVATE_ORIGINS = new Set(${JSON.stringify(blockedPrivateOrigins)});
const CLOUD_MODE = ${JSON.stringify(cloudMode)};
const CLOUD_SUBRESOURCE_DNR = ${JSON.stringify(cloudMode && cloudPublicSubresources)};
const CLOUD_NATIVE_OPERATIONS = new Set(${JSON.stringify(CLOUD_NATIVE_OPERATIONS)});
const cloudPublicOrigin = (${cloudPublicOrigin.toString()});
const cloudTabRules = (${cloudTabRules.toString()});
const stampCloudViewerJpeg = (${stampCloudViewerJpeg.toString()});
${CLOUD_NATIVE_WORKER_SOURCE}
const PERSONAL_PREFIX = "personal:";
const OWNED_TABS_KEY = "mcpV3OwnedTabs"; // gitleaks:allow -- public storage slot identifier, not a credential
const MAX_SCREENSHOT_BASE64_CHARS = 3000000;
const MAX_FULL_PAGE_PIXELS = 40000000;
const MUTATING_OPERATIONS = new Set(${JSON.stringify(PERSONAL_BROWSER_MUTATING_OPERATIONS)});

let socket;
let cloudReady = !CLOUD_MODE;
let reconnectTimer;
let reconnectFailures = 0;
let ownershipTail = Promise.resolve();
const inFlightRequests = new Map();
const mutationQueues = new Map();
const axTargetsByTab = new Map();
const personalConsoleEntries = new Map();
const personalNetworkEntries = new Map();
const personalNetworkCaptures = new Map();
const personalDialogArms = new Map();
const personalViewportSessions = new Map();
const personalTaskDebuggers = new Map();
const personalLegacyRefsByTab = new Map();
const personalDebuggerTransitions = new Map();
globalThis.__mcpV3PersonalPendingInput = new Map();
globalThis.__mcpV3LocalHtmlScopes = new Map();
globalThis.__mcpV3PersonalDebuggerTransitions = personalDebuggerTransitions;
globalThis.__mcpV3PersonalViewportSessions = personalViewportSessions;
globalThis.__mcpV3PersonalTaskDebuggers = personalTaskDebuggers;
globalThis.__mcpV3PersonalDialogArms = personalDialogArms;
function borrowPersonalDebugger(target) {
  const key = String(target.tabId);
  const viewport = globalThis.__mcpV3PersonalViewportSessions?.get(key);
  if (viewport) {
    viewport.borrowers += 1;
    return viewport;
  }
  const dialog = globalThis.__mcpV3PersonalDialogArms?.get(key);
  if (dialog && !dialog.closing) {
    dialog.borrowers += 1;
    return dialog;
  }
  const session = globalThis.__mcpV3PersonalNetworkCaptures?.get(key);
  if (session) {
    session.borrowers = (session.borrowers ?? 0) + 1;
    return session;
  }
  const recording = globalThis.__mcpV3PersonalRecordings?.get(key);
  if (!recording) return null;
  recording.borrowers += 1;
  return recording;
}

// Like Claude's own browser tool, a task keeps Chrome's debugger (and its
// "started debugging this browser" bar) on its tab from the first action until
// the task finishes or pauses, the tab leaves the task, the user takes the turn
// or the tab sits idle; an action only borrows it. Without that hold, which the
// worker installs, the action attaches and detaches the debugger itself.
async function waitPersonalDebuggerTransition(pending, onTimeout) {
  let timer;
  try {
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(coded("BROWSER_WORKER_TIMEOUT", "Chrome debugger transition did not complete."));
      }, 8000);
    });
    return await Promise.race([pending, limit]);
  } finally { clearTimeout(timer); }
}

async function attachGuardedDebugger(target) {
  const key = String(target.tabId);
  if (globalThis.__mcpV3PersonalPendingInput?.has(key)) {
    throw coded("EXECUTION_STATE_INVALID", "Previous CDP input is unresolved; no new debugger action was dispatched.");
  }
  const transitions = globalThis.__mcpV3PersonalDebuggerTransitions;
  // The transition covers attachment AND initialization, or late retirement.
  // Do not start another attach while Chrome may still complete the old one.
  while (transitions?.has(key)) await waitPersonalDebuggerTransition(transitions.get(key));
  if (globalThis.__mcpV3PersonalPendingInput?.has(key)) {
    throw coded("EXECUTION_STATE_INVALID", "Previous CDP input is unresolved; no new debugger action was dispatched.");
  }
  if (borrowPersonalDebugger(target)) return false;
  const held = globalThis.__mcpV3PersonalTaskDebuggers;
  const current = held?.get(key);
  if (current) {
    if (current.ready === false) throw coded("EXECUTION_STATE_INVALID", "Chrome debugger initialization was not confirmed.");
    current.arm();
    return false;
  }
  let abandoned = false;
  const attaching = chrome.debugger.attach(target, "1.3").then(async () => {
    if (abandoned) {
      // The original caller timed out before attachment completed. Do not
      // initialize or dispatch input on its late debugger session.
      await chrome.debugger.detach(target);
      return false;
    }
    if (!held) return true;
    holdPersonalTaskDebugger(target.tabId);
    const session = held.get(key);
    session.ready = false;
    // A failed or abandoned initialization must retire the exact session we
    // attached, inside this same transition, before another action may attach.
    // Never detach a borrowed session or one whose ownership has changed.
    try {
      if (chrome.debugger.onEvent) await sendScopedPersonalCommand(target, "Page.enable");
      if (held.get(key) !== session) throw coded("EXECUTION_STATE_INVALID", "Chrome debugger detached during initialization.");
      if (!abandoned) {
        session.ready = true;
        return false;
      }
    } catch {
      if (held.get(key) !== session) throw coded("EXECUTION_STATE_INVALID", "Chrome debugger detached during initialization; no input was dispatched.");
    }
    // Failed setup or a Page.enable response arriving after the deadline.
    // Keep the transition fenced until Chrome confirms retirement.
    try {
      await chrome.debugger.detach(target);
    } catch {
      throw coded("EXECUTION_STATE_INVALID", "Chrome debugger setup did not complete and its retirement is unconfirmed; no input was dispatched.");
    }
    if (held.get(key) === session) {
      held.delete(key);
      clearTimeout(session.timer);
      if (session.listener) chrome.debugger.onEvent?.removeListener(session.listener);
    }
    if (!abandoned) throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger Page.enable failed; the task session was retired. No input was dispatched.");
    return false;
  }, () => {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger attach was rejected; no input was dispatched. Check whether another debugger owns this tab.");
  });
  transitions?.set(key, attaching);
  const clear = () => { if (transitions?.get(key) === attaching) transitions.delete(key); };
  void attaching.then(clear, clear);
  return await waitPersonalDebuggerTransition(attaching, () => { abandoned = true; });
}

async function detachPersonalDebugger(target, onDetached) {
  const key = String(target.tabId);
  const transitions = globalThis.__mcpV3PersonalDebuggerTransitions;
  if (transitions?.has(key)) {
    throw coded("EXECUTION_STATE_INVALID", "A Chrome debugger transition is already pending.");
  }
  const fence = globalThis.__mcpV3PersonalPendingInput?.get(key);
  const detaching = chrome.debugger.detach(target).then(() => {
    if (onDetached) onDetached();
    fence?.detached?.();
  });
  transitions?.set(key, detaching);
  const clear = () => { if (transitions?.get(key) === detaching) transitions.delete(key); };
  void detaching.then(clear, clear);
  await waitPersonalDebuggerTransition(detaching);
}

async function detachGuardedDebugger(target, attached) {
  if (attached) {
    await detachPersonalDebugger(target);
    return;
  }
  const key = String(target.tabId);
  globalThis.__mcpV3PersonalTaskDebuggers?.get(key)?.arm();
  const viewport = globalThis.__mcpV3PersonalViewportSessions?.get(key);
  if (viewport && viewport.borrowers > 0) {
    viewport.borrowers -= 1;
    return;
  }
  const dialog = globalThis.__mcpV3PersonalDialogArms?.get(key);
  if (dialog && dialog.borrowers > 0) {
    dialog.borrowers -= 1;
    if (dialog.closing && dialog.borrowers === 0) {
      globalThis.__mcpV3PersonalDialogArms?.delete(key);
      if (dialog.attached) await detachPersonalDebugger(target).catch(() => undefined);
      else {
        const network = globalThis.__mcpV3PersonalNetworkCaptures?.get(key);
        if (network) network.borrowers = Math.max(0, (network.borrowers ?? 0) - 1);
      }
    }
    return;
  }
  const borrowed = globalThis.__mcpV3PersonalNetworkCaptures?.get(key);
  if (borrowed) {
    borrowed.borrowers = Math.max(0, (borrowed.borrowers ?? 0) - 1);
    return;
  }
  const recording = globalThis.__mcpV3PersonalRecordings?.get(key);
  if (recording) recording.borrowers = Math.max(0, recording.borrowers - 1);
}

const PERSONAL_DEBUGGER_IDLE_MS = 10 * 60 * 1000;

function holdPersonalTaskDebugger(chromeTabId) {
  const key = String(chromeTabId);
  const held = { fresh: true, timer: undefined, arm: () => undefined };
  held.arm = () => {
    clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      if (personalTaskDebuggers.get(key) !== held) return;
      // A call still running may be using it; look again later.
      if (inFlightRequests.size > 0) held.arm();
      else void releasePersonalTaskDebugger(chromeTabId);
    }, PERSONAL_DEBUGGER_IDLE_MS);
  };
  held.dialog = undefined;
  held.listener = (source, method, params) => {
    if (source?.tabId !== chromeTabId) return;
    if (method === "Page.javascriptDialogClosed") {
      if (held.dialog?.state === "open" && held.dialog.dialogType !== "alert") held.dialog = undefined;
      return;
    }
    if (method !== "Page.javascriptDialogOpening") return;
    const type = String(params?.type || "");
    const message = String(params?.message || "").slice(0, 2000);
    if (!["alert", "confirm", "prompt", "beforeunload"].includes(type)) return;
    const manuallyArmed = personalDialogArms.has(key);
    const dialog = { state: "open", dialogType: type, message,
      url: String(params?.url || ""), at: Date.now() };
    held.dialog = dialog;
    held.dialogHandling = undefined;
    if (type === "alert" && !manuallyArmed) {
      held.dialogHandling = sendScopedPersonalCommand({ tabId: chromeTabId },
        "Page.handleJavaScriptDialog", { accept: true }).then(() => {
          dialog.state = "handled";
        }, () => {
          held.dialogWaiter?.(dialog);
        });
    } else held.dialogWaiter?.(dialog);
  };
  personalTaskDebuggers.set(key, held);
  chrome.debugger.onEvent?.addListener(held.listener);
  held.arm();
}

// True once, for the action that attached the task's debugger: Chrome's
// debugging bar has just appeared and resized the page.
function takeFreshPersonalDebugger(target) {
  const held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(target.tabId));
  if (!held?.fresh) return false;
  held.fresh = false;
  return true;
}

async function releasePersonalTaskDebugger(chromeTabId) {
  const key = String(chromeTabId);
  const transitions = globalThis.__mcpV3PersonalDebuggerTransitions;
  try {
    while (transitions?.has(key)) await waitPersonalDebuggerTransition(transitions.get(key));
  } catch { return false; }
  const held = personalTaskDebuggers.get(key);
  if (!held) return;
  const clearHeld = () => {
    if (personalTaskDebuggers.get(key) !== held) return;
    personalTaskDebuggers.delete(key);
    clearTimeout(held.timer);
    if (held.listener) chrome.debugger.onEvent?.removeListener(held.listener);
  };
  // A viewport, dialog, network capture or recording still on the tab takes the
  // debugger over and detaches it when it ends.
  const heir = personalViewportSessions.get(key) ?? personalDialogArms.get(key) ??
    personalNetworkCaptures.get(key) ?? personalRecordings.get(key);
  if (heir) {
    clearHeld();
    heir.attached = true;
    return;
  }
  // Keep the exact session unavailable until the native detach is confirmed.
  held.ready = false;
  clearTimeout(held.timer);
  try {
    await detachPersonalDebugger({ tabId: chromeTabId }, clearHeld);
    return true;
  } catch { return false; }
}

// Reload only after the current work has safely quiesced. Chrome keeps the
// user's tabs, group membership and storage when an unpacked extension reloads.
let personalExtensionReloadPending = false;
async function reloadPersonalExtensionWhenIdle(expectedVersion) {
  if (personalExtensionReloadPending || typeof expectedVersion !== "string" ||
      !/^\\d+\\.\\d+\\.\\d+$/u.test(expectedVersion) ||
      expectedVersion === EXTENSION_VERSION) return;
  personalExtensionReloadPending = true;
  try {
    const deadline = Date.now() + 30000;
    const busy = async () => {
      const values = await chrome.storage.session.get(null);
      const userTurn = Object.entries(values).some(([key, value]) =>
        key.startsWith(PERSONAL_HANDOFF_PREFIX) && value &&
        typeof value.reason === "string" && value.done !== true);
      return inFlightRequests.size > 0 || mutationQueues.size > 0 ||
        globalThis.__mcpV3PersonalPendingInput?.size > 0 ||
        personalRecordings.size > 0 || personalNetworkCaptures.size > 0 ||
        personalDialogArms.size > 0 || personalViewportSessions.size > 0 ||
        personalDebuggerTransitions.size > 0 ||
        userTurn;
    };
    while (await busy()) {
      if (Date.now() >= deadline) {
        send({ type: "reload-extension-status", state: "deferred",
          reason: "A browser operation, recording or user handoff is still active." });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    const released = await Promise.all([...personalTaskDebuggers.keys()]
      .map((key) => releasePersonalTaskDebugger(Number(key))));
    if (released.some(result => result === false)) {
      send({ type: "reload-extension-status", state: "deferred",
        reason: "Chrome debugger retirement has not been confirmed." });
      return;
    }
    endAllPersonalRecordings();
    send({ type: "reload-extension-status", state: "reloading" });
    chrome.runtime.reload();
  } catch {
    send({ type: "reload-extension-status", state: "deferred",
      reason: "Chrome refused to reload the extension automatically." });
  } finally {
    personalExtensionReloadPending = false;
  }
}

function connect() {
  if (CLOUD_MODE && !cloudReady) return;
  // All entry points, including heartbeat and startup, honor the same backoff.
  if (reconnectTimer !== undefined) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  // A closing socket can be superseded by the periodic reconnect. Its work
  // must stop, and its callbacks must never invalidate the new connection.
  if (socket) {
    for (const controller of inFlightRequests.values()) controller.abort("disconnected");
    endAllPersonalRecordings();
  }
  const connection = new WebSocket(BRIDGE_URL);
  socket = connection;
  let openedAt;
  connection.onopen = () => {
    if (socket !== connection) return;
    openedAt = performance.now();
    send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      extensionVersion: EXTENSION_VERSION,
      browser: "chrome",
      profile: "personal",
      ...(CLOUD_MODE ? {cloudProviderVersion:1,cloudDnrReady:cloudReady,
        ...(CLOUD_SUBRESOURCE_DNR?{cloudSubresourceDnrReady:cloudReady}:{})} : {}),
      capabilities: CAPABILITIES,
    });
    if (!CLOUD_MODE) {
      void pushPersonalSiteApprovals();
      void pushPersonalTaskMessages();
      void pushPersonalWakeSettings();
    }
  };
  connection.onmessage = (event) => {
    if (socket === connection) void handleMessage(event.data);
  };
  connection.onerror = () => undefined;
  connection.onclose = () => {
    if (socket !== connection) return;
    socket = undefined;
    if (CLOUD_MODE) {
      cloudReady = false;
      void cloudQueue(cloudRetireAll).catch(()=>{}); // supervisor must establish a fresh provider lifetime
    }
    for (const controller of inFlightRequests.values()) controller.abort("disconnected");
    endAllPersonalRecordings();
    // A hello/open alone is not proof of stability: competing clients can
    // replace each other immediately after every successful handshake.
    if (openedAt !== undefined && performance.now() - openedAt >= 60000) reconnectFailures = 0;
    const delayMs = Math.min(30000, Math.round(1000 * 2 ** reconnectFailures * (1 + Math.random() * 0.25)));
    reconnectFailures = Math.min(reconnectFailures + 1, 5);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delayMs);
  };
}

function send(value, timing) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  const started = performance.now();
  let raw = JSON.stringify(value);
  if (timing) {
    timing.serializationMs = performance.now() - started;
    timing.totalMs = performance.now() - timing.started;
    const safe = { receivedAt: timing.receivedAt, totalMs: timing.totalMs, queueMs: timing.queueMs,
      actionMs: timing.actionMs, snapshotMs: timing.snapshotMs, serializationMs: timing.serializationMs };
    // Append the small fixed metadata without serializing the result a second time.
    raw = raw.slice(0, -1) + ',"timing":' + JSON.stringify(safe) + '}';
  }
  socket.send(raw);
}

async function handleMessage(raw) {
  const received = performance.now();
  const receivedAt = Date.now();
  let message;
  try {
    message = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (CLOUD_MODE && message?.type==="cloud-renew") {void cloudRenew(message).catch(()=>socket?.close(1008,"cloud member renewal failed"));return;}
  if (CLOUD_MODE && ["cloud-admit-result","cloud-retire-result"].includes(message?.type)) {
    cloudPending.get(message.id)?.(undefined,message);
    return;
  }
  if (CLOUD_MODE && message?.type === "cloud-revoke") {
    void cloudRevoke(message).catch(()=>socket?.close(1008,"cloud grant revoke failed"));
    return;
  }
  if (CLOUD_MODE && message?.type !== "request" && message?.type !== "cancel" && message?.type !== "heartbeat-ack" && message?.type !== "hello-ack") return;
  if (message?.type === "reload-extension") {
    void reloadPersonalExtensionWhenIdle(message.expectedVersion);
    return;
  }
  if (message?.type === "cancel" && typeof message.id === "string") {
    inFlightRequests.get(message.id)?.abort("cancelled");
    return;
  }
  if (message?.type === "site-approval-request") {
    void recordPersonalApprovalRequest(message).catch(() => undefined);
    return;
  }
  if (message?.type === "one-use-confirmation-request") {
    // A legacy bridge must not hold an operation waiting for Chrome UI.
    if (typeof message.id === "string") send({ type: "one-use-confirmation-result",
      id: message.id, tabId: message.tabId, approved: false });
    return;
  }
  if (message?.type === "task-messages-delivered") {
    void markPersonalTaskMessagesDelivered(message.ids).catch(() => undefined);
    return;
  }
  if (message?.type === "wake-chrome" && typeof message.id === "string") {
    void wakePersonalChatTab(message.text).catch(() => "failed")
      .then((outcome) => send({ type: "wake-chrome-result", id: message.id, outcome }));
    return;
  }
  if (message?.type === "wake-status") {
    void recordPersonalWakeStatus(message.status).catch(() => undefined);
    return;
  }
  if (message?.type === "task-question") {
    void recordPersonalTaskQuestion(message).catch(() => undefined);
    return;
  }
  if (message?.type === "task-messages-external") {
    void recordPersonalExternalTaskMessage(message.message).catch(() => undefined);
    return;
  }
  if (message?.type === "recording-cancel") {
    cancelPersonalRecording(message.recordingId);
    return;
  }
  if (message?.type !== "request" || typeof message.id !== "string") return;

  const operation = String(message.operation);
  const timing = message.measureTiming === true ? { started: received, receivedAt, totalMs: 0, queueMs: 0, actionMs: 0, snapshotMs: 0, serializationMs: 0 } : undefined;
  const controller = new AbortController();
  inFlightRequests.set(message.id, controller);
  const requestSocket = socket;
  // Report only fixed stage names, never DOM, arguments or CDP payloads.
  const reportPhase = ["snapshot", "screenshot", "scroll", "click"].includes(operation)
    ? (phase) => {
        if (socket !== requestSocket) return;
        try { send({ type: "request-phase", id: message.id, phase }); } catch {}
      }
    : undefined;
  const deadlineMs = typeof message.deadlineAt === "string"
    ? Date.parse(message.deadlineAt) - Date.now()
    : Number.POSITIVE_INFINITY;
  let deadlineTimer;
  if (Number.isFinite(deadlineMs)) {
    if (deadlineMs <= 0) controller.abort("deadline");
    else deadlineTimer = setTimeout(() => controller.abort("deadline"), Math.min(deadlineMs, 125000));
  }

  try {
    const result = await runRequest(operation, message.input ?? {}, controller.signal, timing, reportPhase, message.id);
    if (socket === requestSocket) send({ type: "response", id: message.id, ok: true, result }, timing);
  } catch (error) {
    const normalized = normalizeRequestError(operation, controller.signal, error);
    if (socket === requestSocket) send({
      type: "response",
      id: message.id,
      ok: false,
      error: {
        code: typeof normalized?.code === "string" ? normalized.code : "INTERNAL_ERROR",
        message: normalized instanceof Error ? normalized.message : String(normalized),
      },
    }, timing);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (inFlightRequests.get(message.id) === controller) inFlightRequests.delete(message.id);
  }
}

async function runRequest(operation, input, signal, timing, reportPhase, requestId) {
  if (CLOUD_MODE) {
    if (!CLOUD_NATIVE_OPERATIONS.has(operation) || (operation === "finishTask" && (input?.pause || input?.keepOpen || typeof input?.taskId !== "string")))
      throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Operation is unavailable in the public cloud browser.");
    if (typeof input?.tabId === "string" && operation !== "closeTab") {
      const tabId=chromeTabIdFrom(input.tabId);
      cloudRequire(tabId);
      if (operation==="sequence" && Array.isArray(input.steps)) {
        for (const step of input.steps) if(step.action==="navigate") cloudRequire(tabId,step.url);
      }
    }
  }
  const queueKey = mutationQueueKey(operation, input);
  const queuedAt = performance.now();
  const execute = async () => {
    if (timing && queueKey) timing.queueMs = performance.now() - queuedAt;
    const started = performance.now();
    const previousSnapshot = timing?.snapshotMs ?? 0;
    reportPhase?.("ownership");
    await refuseDuringPersonalHandoff(operation, input);
    await refusePausedPersonalTab(operation, input);
    // Bind local operations to the selected file and current document before
    // dispatch. Privileged cross-file and cross-frame operations stay blocked.
    const local = await guardLocalHtmlOperation(operation, input);
    throwIfAborted(signal, operation, false);
    if (queueKey && typeof input?.tabId === "string" && !["closeTab", "dialog", "videoStop"].includes(operation) &&
        globalThis.__mcpV3PersonalPendingInput?.has(String(chromeTabIdFrom(input.tabId)))) {
      throw coded("EXECUTION_STATE_INVALID", "Previous CDP input is unresolved; no new tab operation was dispatched.");
    }
    const releaseLocal = local ? acquireLocalHtmlScope(local) : undefined;
    try {
      if(CLOUD_MODE && input.__cloudViewerFrameDigest!==undefined)await assertCloudDisplayedFrame(input,chromeTabIdFrom(input.tabId));
      const result = await perform(operation, input, signal, timing, reportPhase, requestId);
      if (local && operation !== "navigate") {
        try { await assertLocalHtmlGrant(local.tabId, local.grant); }
        catch { throw coded(queueKey ? "EXECUTION_OUTCOME_UNKNOWN" : "ACTION_BLOCKED_BY_POLICY",
          "The shared HTML document changed during the operation; no result from another document is returned."); }
      }
      return result;
    }
    finally {
      releaseLocal?.();
      if (timing) timing.actionMs += Math.max(0, performance.now() - started - (timing.snapshotMs - previousSnapshot));
    }
  };
  if (!queueKey) {
    throwIfAborted(signal, operation, false);
    const result = await execute();
    throwIfAborted(signal, operation, false);
    return result;
  }

  reportPhase?.("queued");
  return enqueueMutation(queueKey, async () => {
    if (timing) timing.queueMs = performance.now() - queuedAt;
    throwIfAborted(signal, operation, false);
    let started = false;
    try {
      started = true;
      const result = await execute();
      throwIfAborted(signal, operation, started);
      return result;
    } catch (error) {
      // Keep the native interruption evidence, including completed frame steps.
      if (signal.aborted && error?.code !== "EXECUTION_OUTCOME_UNKNOWN") {
        throw cancellationError(operation, signal, started);
      }
      throw error;
    }
  });
}

async function perform(operation, input, signal, timing, reportPhase, requestId) {
  switch (operation) {
    case "tabs": return tabs(input, signal);
    case "selectTab": return selectOwnedTab(input, signal);
    case "dialog": return observePersonalDialog(input, signal);
    case "viewport": return configurePersonalViewport(input, signal);
    case "upload": return uploadPersonalFiles(input, signal);
    case "download": return downloadPersonalFile(input, signal);
    case "open": return open(input, signal, requestId);
    case "navigate": return navigate(input, signal, requestId);
    case "snapshot": return snapshot(input, signal, reportPhase);
    case "evaluate": return evaluatePage(input, signal);
    case "click": return click(input, signal, reportPhase);
    case "hover": return hover(input, signal);
    case "drag": return drag(input, signal);
    case "scroll": return scroll(input, signal, reportPhase);
    case "fill": return fill(input, signal);
    case "formInput": return formInput(input, signal);
    case "type": return typeText(input, signal);
    case "press": return press(input, signal);
    case "wait": return wait(input, signal);
    case "extract": return extract(input, signal);
    case "frameExtract": return frameExtract(input, signal);
    case "frameClick": return frameClick(input, signal);
    case "frameFill": return frameFill(input, signal);
    case "profilePage": return profilePage(input, signal);
    case "domIndex": return domIndex(input, signal);
    case "frameSequence": return frameSequence(input, signal);
    case "navigatePath": return navigatePath(input, signal);
    case "sequence": return sequence(input, signal, timing);
    case "screenshot": return screenshot(input, signal, reportPhase);
    case "console": return readPersonalConsole(input, signal);
    case "networkList": return readPersonalNetwork(input, signal);
    case "networkInspect": return inspectPersonalNetwork(input, signal);
    case "pdf": return printPersonalPdf(input, signal);
    case "videoStart": return startPersonalRecording(input, signal);
    case "videoStop": return stopPersonalRecording(input, signal);
    case "goBack": return goBack(input, signal);
    case "goForward": return goForward(input, signal);
    case "closeTab": return closeTab(input, signal);
    case "finishTask": return finishTask(input, signal);
    default: throw coded("BROWSER_CAPABILITY_UNSUPPORTED", operation + " is not supported by personal browser mode.");
  }
}

async function tabs(input) {
  return withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    // A failed Chrome query is not an empty inventory. Prune only against a
    // successful enumeration, not a transient tabs.get failure.
    const live = await chrome.tabs.query({}).catch(() => undefined);
    if (!Array.isArray(live)) throw coded("BROWSER_DISCONNECTED", "Chrome tab inventory is unavailable.");
    const liveTabs = new Map(live.map(tab => [tab.id, tab]));
    const result = [];
    const observedGroups = new Map();
    const conflictingGroups = new Set();
    let detachedTabCount = 0;
    let changed = false;
    for (const [key, metadata] of Object.entries(owned)) {
      const groupTaskId = metadata.taskId ?? metadata.mcpGroupKey;
      if (input.taskId && groupTaskId !== input.taskId) continue;
      const chromeTabId = Number(key);
      if (CLOUD_MODE && !cloudLive(chromeTabId)) continue;
      const tab = liveTabs.get(chromeTabId);
      if (!tab) {
        delete owned[key];
        changed = true;
        continue;
      }
      if (Number.isInteger(metadata.mcpGroupId) && Number.isInteger(tab.groupId) &&
          metadata.mcpGroupId !== tab.groupId) {
        detachedTabCount++;
        continue;
      }
      if (metadata.localHtmlGrant) {
        try {
          const grant = await refreshLocalHtmlGrant(chromeTabId, metadata, tab);
          if (grant.documentId !== metadata.localHtmlGrant.documentId) {
            metadata.localHtmlGrant = grant;
            changed = true;
          }
        } catch { detachedTabCount++; continue; }
      }
      if (Number.isInteger(tab.groupId) && tab.groupId >= 0 && tab.groupId === metadata.mcpGroupId) {
        const entry = observedGroups.get(tab.groupId) ?? { groupId: tab.groupId, tabCount: 0,
          ...(groupTaskId ? { taskId: groupTaskId } : {}) };
        if (entry.taskId !== groupTaskId) conflictingGroups.add(tab.groupId);
        entry.tabCount++;
        observedGroups.set(tab.groupId, entry);
      }
      result.push(toBrowserTab(metadata, tab));
    }
    if (changed) await writeOwnedTabs(owned);
    const openTabs = await listPersonalOpenTabs(owned);
    for (const id of conflictingGroups) observedGroups.delete(id);
    // Existing recovered groups from older extensions have no exclusion
    // snapshot. Initialize from the live inventory, never adopt old siblings.
    const recovered = [...observedGroups.values()].filter(group => group.taskId?.startsWith("shared-recovered-"));
    if (recovered.length) {
      const previous = await readSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY);
      const missing = recovered.filter(group => previous[String(group.groupId)]?.taskId !== group.taskId);
      if (missing.length) await changeSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY, (groups) => {
        for (const group of missing) {
          const key = String(group.groupId);
          if (groups[key]?.taskId !== group.taskId) groups[key] = {
            taskId: group.taskId,
            excludedTabIds: live.filter(tab => {
              const entry = owned[String(tab.id)];
              return tab.groupId === group.groupId && Number.isSafeInteger(tab.id) &&
                (entry?.mcpGroupId !== group.groupId || (entry.taskId ?? entry.mcpGroupKey) !== group.taskId);
            }).map(tab => tab.id),
          };
        }
      });
    }
    const sharing = await personalSharingDiagnostics(observedGroups, detachedTabCount, input.taskId);
    return { tabs: result, ...(openTabs ? { openTabs } : {}), ...(sharing ? { sharing } : {}) };
  });
}

// Titles and addresses of other tabs only while the legacy explicit opt-in is enabled.
// Query strings and fragments are dropped, private hosts are
// skipped, and none of these tabs can be controlled until the user shares it.
async function listPersonalOpenTabs(owned) {
  if (!(await personalTabContextEnabled())) return undefined;
  const all = await chrome.tabs.query({}).catch(() => []);
  const openTabs = [];
  for (const tab of all) {
    if (openTabs.length >= 100) break;
    if (!Number.isSafeInteger(tab.id) || owned[String(tab.id)]) continue;
    let url;
    try {
      url = new URL(assertPersonalNavigationTarget(tab.url));
      if (isPrivateHost(url.hostname)) continue;
    } catch {
      continue;
    }
    openTabs.push({ url: (url.origin + url.pathname).slice(0, 500), active: tab.active === true,
      ...(typeof tab.title === "string" && tab.title ? { title: tab.title.slice(0, 200) } : {}) });
  }
  return openTabs;
}

const PERSONAL_TAB_CONTEXT_KEY = "mcpV3PersonalTabContext";

async function personalTabContextEnabled() {
  const value = await chrome.storage.session.get(PERSONAL_TAB_CONTEXT_KEY).catch(() => ({}));
  return value?.[PERSONAL_TAB_CONTEXT_KEY] === true;
}

// An explicitly shared tab remains user-owned. MCP never closes it;
// finishing tasks or revoking sharing only releases it.
async function personalTabSharingDispatch(message, expectedLocalHtmlUrl) {
  if (["mcp-tab-context", "mcp-tab-notify", "mcp-tab-confirm-drag"].includes(message.type)) {
    if (typeof message.enabled !== "boolean") throw Error("invalid");
    if (message.type === "mcp-tab-context") {
      await chrome.storage.session.set({ [PERSONAL_TAB_CONTEXT_KEY]: message.enabled });
    } else {
      const key = { "mcp-tab-notify": PERSONAL_NOTIFY_ON_FINISH_KEY,
        "mcp-tab-confirm-drag": PERSONAL_CONFIRM_DRAG_KEY }[message.type];
      await chrome.storage.local.set({ [key]: message.enabled });
    }
  }
  if (!Number.isSafeInteger(message.tabId)) throw Error("no-tab");
  const tab = await chrome.tabs.get(message.tabId);
  if (message.type === "mcp-tab-stop") {
    await finishTask({ keepOpen: true });
    return { ok: true, stopped: true };
  }
  const pendingShare = await readPendingPersonalShare(tab.id);
  if (pendingShare && (message.type === "mcp-tab-share" || message.type === "mcp-tab-unshare")) {
    await answerPersonalShare(tab.id, message.type === "mcp-tab-share");
  } else if (message.type === "mcp-tab-share") {
    // A tab shared through the trusted extension channel gets an MCP group: tabs dragged
    // into that group are shared too. The group is not a task, so its tabs keep
    // their approvals while they stay shared, as before.
    let groupKey = PERSONAL_POPUP_SHARE_PREFIX + crypto.randomUUID();
    let placement;
    const url = await withOwnershipLock(async () => {
      const owned = await readOwnedTabs();
      if (owned[String(tab.id)]) throw Error("already-owned");
      const current = await chrome.tabs.get(tab.id);
      // A fresh Chrome New Tab may be grouped, but never inspected until it
      // navigates to a permitted http(s) page.
      if (expectedLocalHtmlUrl && current.url !== expectedLocalHtmlUrl) {
        throw coded("NAVIGATION_BLOCKED", "The chosen local HTML tab changed before sharing.");
      }
      const localHtmlGrant = expectedLocalHtmlUrl ? await readLocalHtmlGrant(current) : undefined;
      const sharedUrl = localHtmlGrant ? undefined : personalShareTarget(current.url);
      // The explicit gesture may re-establish the selected tab in its current
      // MCP-looking group. Never adopt the other existing tabs by title.
      if (Number.isInteger(current.groupId) && current.groupId >= 0) {
        const knownTask = await mcpGroupTask(current.groupId);
        const group = await chrome.tabGroups?.get?.(current.groupId).catch(() => undefined);
        if (!knownTask && isMcpVisualGroup(group) &&
            Object.values(owned).some(entry => entry.mcpGroupId === current.groupId)) {
          throw coded("STATE_NOT_REACHED", "MCP group ownership is inconsistent; share only after reconciliation.");
        }
        if (knownTask || isMcpVisualGroup(group)) {
          // Existing orphan siblings have no sharing provenance. Snapshot them
          // before admitting future arrivals; a late event is not consent.
          groupKey = knownTask ?? ("shared-recovered-" + crypto.randomUUID());
          if (!knownTask) {
            const siblings = await chrome.tabs.query({ groupId: current.groupId });
            await changeSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY, (groups) => {
              groups[String(current.groupId)] = { taskId: groupKey,
                excludedTabIds: siblings.filter(sibling => sibling.id !== current.id &&
                  Number.isSafeInteger(sibling.id)).map(sibling => sibling.id) };
            });
          }
          if (knownTask) enforcePersonalTaskTabLimit(owned, knownTask);
          placement = { groupId: current.groupId, windowId: current.windowId };
        }
      }
      const now = new Date().toISOString();
      owned[String(tab.id)] = {
        tabId: PERSONAL_PREFIX + tab.id, lifecycle: "external", ownership: "user",
        purpose: "Aba compartilhada pelo usuário", reusable: false, protected: true, sticky: false,
        createdAt: now, lastUsedAt: now, ...(sharedUrl ? { requestedUrl: sharedUrl } : {}),
        ...(localHtmlGrant ? { localHtmlGrant } : {}),
      };
      await writeOwnedTabs(owned);
      return localHtmlGrant ? "HTML local" : sharedUrl;
    });
    await setPersonalSharedBadge(tab.id, true);
    pendingMcpTabs.add(tab.id);
    try {
      const groupId = placement?.groupId ?? await assignMcpTaskGroup(tab.id, groupKey, undefined, url);
      if (Number.isInteger(groupId)) {
        await rememberMcpGroup(groupId, groupKey);
        await attachSharedTabToTask(tab.id, groupKey, groupId);
      } else {
        throw coded("STATE_NOT_REACHED", "Chrome did not confirm the shared tab group.");
      }
    } catch (error) {
      await releasePersonalSharedTab(tab.id).catch(() => undefined);
      throw error;
    } finally {
      pendingMcpTabs.delete(tab.id);
    }
  } else if (message.type === "mcp-tab-unshare") {
    const owned = await readOwnedTabs();
    const metadata = owned[String(tab.id)];
    if (metadata?.ownership !== "user") throw Error("not-shared");
    await releasePersonalSharedTab(tab.id);
    // Leaving its MCP group undoes a group the share started; Chrome drops an empty group.
    const current = await chrome.tabs.get(tab.id).catch(() => undefined);
    if (current && Number.isInteger(metadata.mcpGroupId) && current.groupId === metadata.mcpGroupId) {
      await chrome.tabs.ungroup(tab.id).catch(() => undefined);
    }
  } else if (message.type === "mcp-tab-resume") {
    if (!(await resumePersonalHandoff(tab.id))) throw Error("not-waiting");
  } else if (message.type === "mcp-tab-message") {
    // "Enviar e devolver": the note goes first, so it reaches the browser_wait that is waiting for the tab.
    const handoff = message.resume === true ? await readPersonalHandoff(tab.id) : undefined;
    if (message.resume === true && (!handoff || handoff.done)) throw Error("not-waiting");
    await sendPersonalTaskMessage(tab.id, message.text);
    if (message.resume === true) await resumePersonalHandoff(tab.id);
  } else if (message.type === "mcp-tab-wake") {
    await setPersonalWakeEnabled(message.enabled);
  } else if (message.type === "mcp-tab-approve") {
    if (!(await grantPersonalSiteApproval(tab.id))) throw Error("not-requested");
  } else if (message.type === "mcp-tab-revoke") {
    const origin = new URL(tab.url).origin;
    if (message.expectedOrigin !== undefined && message.expectedOrigin !== origin) throw Error("site-changed");
    await withPersonalSiteGrants(async () => {
      await changePersonalSiteGrants((grants) => grants.filter((grant) => grant.origin !== origin));
      const permanent = await readPersonalPermanentScriptOrigins();
      if (permanent.includes(origin)) {
        await chrome.storage.local.set({ [PERSONAL_PERMANENT_SCRIPT_ORIGINS_KEY]: permanent.filter((site) => site !== origin) });
        await pushPersonalSiteApprovals();
      }
    });
  } else if (message.type === "mcp-tab-auto") {
    // The old popup setting is retired; hidden persistent approvals are
    // neither read nor created in autonomous mode.
    throw Error("unsupported");
  } else if (!["mcp-tab-status", "mcp-tab-context", "mcp-tab-notify", "mcp-tab-confirm-drag"]
    .includes(message.type)) {
    throw Error("unsupported");
  }
  const owned = await readOwnedTabs();
  const metadata = owned[String(tab.id)];
  let shareable = false;
  try {
    if (!/^file:/i.test(tab.url) || !localHtmlUrl(tab.url)) personalShareTarget(tab.url);
    shareable = !metadata;
  } catch {
    shareable = false;
  }
  const handoff = metadata ? await readPersonalHandoff(tab.id) : undefined;
  const waiting = handoff && !handoff.done ? handoff.reason : undefined;
  const notify = (await chrome.storage.local.get(PERSONAL_NOTIFY_ON_FINISH_KEY).catch(() => ({})))?.[PERSONAL_NOTIFY_ON_FINISH_KEY] === true;
  return { ok: true, shared: metadata?.ownership === "user", mcp: metadata?.ownership === "mcp",
    shareable, context: await personalTabContextEnabled(), notify,
    confirmDrag: await personalDragShareNeedsConfirmation(),
    ...(await readPendingPersonalShare(tab.id) ? { pendingShare: (await readPendingPersonalShare(tab.id)).title } : {}),
    ...(waiting ? { waiting } : {}), ...(await personalApprovalStatus(tab)),
    inbox: await personalTaskInboxStatus(tab.id), wake: await personalWakeStatus() };
}

// What the popup shows about approvals for the site of the current tab.
async function personalApprovalStatus(tab) {
  let url;
  try {
    url = new URL(assertPersonalNavigationTarget(tab.url));
  } catch {
    return { autoEligible: false, auto: false, grants: [], autoSites: await readPersonalAutoSites() };
  }
  const request = await readPersonalApprovalRequest(tab.id);
  const autoSites = await readPersonalAutoSites();
  return {
    autoEligible: true, auto: autoSites.includes(url.hostname), autoSites,
    grants: [...new Set((await readPersonalSiteGrants()).filter((grant) => grant.origin === url.origin)
      .map((grant) => grant.category + " " + (typeof grant.taskId === "string" ? "task" : "tab")))]
      .map((key) => ({ category: key.split(" ")[0], until: key.split(" ")[1] })),
    permanentScript: (await readPersonalPermanentScriptOrigins()).includes(url.origin),
    ...(request?.origin === url.origin ? { approval: request.category } : {}),
  };
}

const PERSONAL_SITE_GRANTS_KEY = "mcpV3SiteGrants";
const PERSONAL_PERMANENT_SCRIPT_ORIGINS_KEY = "mcpV3RememberedJavaScriptOrigins";
const PERSONAL_AUTO_SITES_KEY = "mcpV3AutoApproveSites";
const PERSONAL_APPROVAL_REQUEST_PREFIX = "mcpV3ApprovalRequest:";
const PERSONAL_REVOKE_MENU_ID = "mcp-revoke-site";
// Deleting, paying, sending, publishing, credentials and contracts are never
// approved per site: each one keeps its own confirmation.
const PERSONAL_APPROVAL_LABELS = {
  "submit-form": "Salvar e confirmar formulários",
  "upload-file": "Enviar arquivos",
  "execute-script": "Executar JavaScript",
};

async function readPersonalSiteGrants() {
  const value = await chrome.storage.session.get(PERSONAL_SITE_GRANTS_KEY).catch(() => ({}));
  const grants = Array.isArray(value?.[PERSONAL_SITE_GRANTS_KEY]) ? value[PERSONAL_SITE_GRANTS_KEY] : [];
  return grants.filter((grant) => grant && typeof grant.origin === "string" && typeof grant.category === "string" &&
    typeof grant.tabId === "string");
}

async function writePersonalSiteGrants(grants) {
  await chrome.storage.session.set({ [PERSONAL_SITE_GRANTS_KEY]: grants });
  await pushPersonalSiteApprovals();
}

// Requests, grants and their clean-ups run one at a time, so a click and a
// clean-up never overwrite each other or revive a request.
let personalSiteGrantsQueue = Promise.resolve();
function withPersonalSiteGrants(task) {
  const next = personalSiteGrantsQueue.then(task);
  personalSiteGrantsQueue = next.catch(() => undefined);
  return next;
}

async function changePersonalSiteGrants(change) {
  const grants = await readPersonalSiteGrants();
  const updated = change(grants);
  if (updated.length !== grants.length || updated.some((grant, index) => grant !== grants[index])) {
    await writePersonalSiteGrants(updated);
  }
}

async function readPersonalAutoSites() {
  // The removed popup option must not leave invisible persistent auto-grants.
  return [];
}

// Only an explicit Chrome notification choice remembers JavaScript on one exact HTTPS origin.
async function readPersonalPermanentScriptOrigins() {
  const value = await chrome.storage.local.get(PERSONAL_PERMANENT_SCRIPT_ORIGINS_KEY).catch(() => ({}));
  const origins = value?.[PERSONAL_PERMANENT_SCRIPT_ORIGINS_KEY];
  return Array.isArray(origins) ? [...new Set(origins.filter((origin) => {
    if (typeof origin !== "string" || !origin.startsWith("https://")) return false;
    try { return new URL(origin).origin === origin; } catch { return false; }
  }))].slice(0, 100) : [];
}

// The bridge learns approvals only from here and never grants one itself.
async function pushPersonalSiteApprovals() {
  const grants = await readPersonalSiteGrants();
  send({
    type: "site-approvals",
    ...(grants.some((grant) => grant.category === "consult-form") ? {
      consultationGrants: grants.filter((grant) => grant.category === "consult-form" && !grant.taskId)
        .map((grant) => ({ origin: grant.origin, tabId: grant.tabId })),
    } : {}),
    grants: grants.filter((grant) => grant.category !== "consult-form").map((grant) => ({ origin: grant.origin, category: grant.category,
      ...(typeof grant.taskId === "string" ? { taskId: grant.taskId } : { tabId: grant.tabId }) })),
    autoSites: await readPersonalAutoSites(),
    permanentScriptOrigins: await readPersonalPermanentScriptOrigins(),
  });
}

// The toolbar describes JavaScript access explicitly. This user gesture grants
// consultations and scripts only for the current tab and exact origin. The
// normal typed action guards remain separate; scripts can read and modify data.
function grantPersonalSharedAccess(chromeTabId, expectedOrigin) {
  return withPersonalSiteGrants(async () => {
    const metadata = (await readOwnedTabs())[String(chromeTabId)];
    const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    if (metadata?.ownership !== "user" || !tab?.url || !expectedOrigin) return false;
    let origin;
    try { origin = new URL(assertPersonalNavigationTarget(tab.url)).origin; } catch { return false; }
    if (origin !== expectedOrigin) return false;
    const tabId = PERSONAL_PREFIX + chromeTabId;
    const categories = ["consult-form", "execute-script"];
    const grantedAt = Date.now();
    await changePersonalSiteGrants((grants) => [...grants.filter((candidate) =>
      candidate.tabId !== tabId || candidate.taskId || !categories.includes(candidate.category)),
      ...categories.map((category) => ({ origin, category, tabId, grantedAt }))]);
    return true;
  });
}

async function readPersonalApprovalRequest(chromeTabId) {
  const key = PERSONAL_APPROVAL_REQUEST_PREFIX + chromeTabId;
  const value = await chrome.storage.session.get(key).catch(() => ({}));
  return value?.[key];
}

async function clearPersonalApprovalRequest(chromeTabId) {
  await chrome.storage.session.remove(PERSONAL_APPROVAL_REQUEST_PREFIX + chromeTabId).catch(() => undefined);
  await Promise.resolve(chrome.notifications?.clear?.("mcp-approval:" + chromeTabId)).catch(() => undefined);
}

// The bridge asks after it refused an action. The request is recorded only
// for an MCP or shared tab still on that origin, with the tab's own task, and
// the user answers through Chrome notification. There is no time
// limit: a grant lasts until its task ends or, for a tab without a task, until
// that tab leaves MCP.
function recordPersonalApprovalRequest(message) {
  return withPersonalSiteGrants(async () => {
    if (!Object.hasOwn(PERSONAL_APPROVAL_LABELS, message.category) || typeof message.origin !== "string") return;
    const chromeTabId = chromeTabIdFrom(message.tabId);
    const metadata = (await readOwnedTabs())[String(chromeTabId)];
    const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    if (!metadata || !tab) return;
    const origin = new URL(tab.url).origin;
    if (origin !== message.origin) return;
    const taskId = typeof metadata.taskId === "string" ? metadata.taskId : undefined;
    await chrome.storage.session.set({ [PERSONAL_APPROVAL_REQUEST_PREFIX + chromeTabId]: {
      origin, category: message.category, ...(taskId ? { taskId } : {}), requestedAt: Date.now(),
    } });
    // Legacy request metadata is retained without raising a notification.
  });
}

function grantPersonalSiteApproval(chromeTabId, rememberScript = false) {
  return withPersonalSiteGrants(async () => {
    const request = await readPersonalApprovalRequest(chromeTabId);
    await clearPersonalApprovalRequest(chromeTabId);
    if (!request) return false;
    const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    let origin;
    try {
      origin = new URL(tab?.url).origin;
    } catch {
      return false;
    }
    // The tab left that site, or MCP no longer holds it in that task: nothing is granted.
    const metadata = (await readOwnedTabs())[String(chromeTabId)];
    if (origin !== request.origin || !metadata || metadata.taskId !== request.taskId) return false;
    if (rememberScript) {
      if (request.category !== "execute-script" || !origin.startsWith("https://")) return false;
      const existing = await readPersonalPermanentScriptOrigins();
      if (!existing.includes(origin) && existing.length >= 100) return false;
      await chrome.storage.local.set({ [PERSONAL_PERMANENT_SCRIPT_ORIGINS_KEY]: [...new Set([...existing, origin])] });
      await pushPersonalSiteApprovals();
      return true;
    }
    const grant = { origin, category: request.category, tabId: PERSONAL_PREFIX + chromeTabId,
      ...(request.taskId ? { taskId: request.taskId } : {}), grantedAt: Date.now() };
    const owner = (candidate) => typeof candidate.taskId === "string" ? "task:" + candidate.taskId : "tab:" + candidate.tabId;
    await changePersonalSiteGrants((grants) => [...grants.filter((candidate) => candidate.origin !== origin ||
      candidate.category !== grant.category || owner(candidate) !== owner(grant)), grant]);
    return true;
  });
}

// Approvals given for a task end with it, as do those of its tabs that have
// no task; requests on its tabs are dropped.
function clearPersonalTaskApprovals(taskId, chromeTabIds) {
  return withPersonalSiteGrants(async () => {
    for (const chromeTabId of chromeTabIds) await clearPersonalApprovalRequest(chromeTabId);
    const tabIds = chromeTabIds.map((chromeTabId) => PERSONAL_PREFIX + chromeTabId);
    await changePersonalSiteGrants((grants) => grants.filter((grant) => typeof grant.taskId === "string"
      ? taskId !== undefined && grant.taskId !== taskId
      : !tabIds.includes(grant.tabId)));
  });
}

// A tab without a task keeps its approvals only while it stays with MCP.
function clearPersonalTabApprovals(chromeTabId) {
  return withPersonalSiteGrants(async () => {
    await clearPersonalApprovalRequest(chromeTabId);
    await changePersonalSiteGrants((grants) => grants.filter((grant) => typeof grant.taskId === "string" ||
      grant.tabId !== PERSONAL_PREFIX + chromeTabId));
  });
}

async function releasePersonalSharedTab(chromeTabId) {
  await finalizePersonalDialog(chromeTabId, true);
  await resetPersonalViewport(chromeTabId, undefined, false).catch(() => undefined);
  await removeOwnedTab(chromeTabId);
  await clearPersonalHandoff(chromeTabId);
  await clearPersonalTabApprovals(chromeTabId);
  await setPersonalSharedBadge(chromeTabId, false);
}

async function setPersonalSharedBadge(chromeTabId, shared) {
  await Promise.resolve(chrome.action?.setBadgeBackgroundColor?.({ tabId: chromeTabId, color: "#2563eb" }))
    .catch(() => undefined);
  await Promise.resolve(chrome.action?.setBadgeText?.({ tabId: chromeTabId, text: shared ? "MCP" : "" }))
    .catch(() => undefined);
}

// Chrome resets tab-specific action state on navigation. Restore presentation
// from the current grant, not from the group title or a stale event. This does
// not grant access or rebind document identity; dispatch retains its fences.
async function refreshPersonalToolbarBadge(chromeTabId) {
  await withOwnershipLock(async () => {
    const metadata = (await readOwnedTabs())[String(chromeTabId)];
    if (!metadata) return; // preserve global notices and unrelated/pending tabs
    const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    let valid = Boolean(tab && Number.isInteger(metadata.mcpGroupId) &&
      tab.groupId === metadata.mcpGroupId);
    if (valid) {
      try {
        if (metadata.localHtmlGrant) {
          const current = await readLocalHtmlGrant(tab);
          valid = metadata.ownership === "user" && current.url === metadata.localHtmlGrant.url;
        } else personalShareTarget(tab.url);
      } catch { valid = false; }
    }
    const handoff = valid ? await readPersonalHandoff(chromeTabId) : undefined;
    if (handoff && !handoff.done) {
      await Promise.resolve(chrome.action?.setBadgeBackgroundColor?.({ tabId: chromeTabId, color: "#d97706" }))
        .catch(() => undefined);
      await Promise.resolve(chrome.action?.setBadgeText?.({ tabId: chromeTabId, text: "VOCÊ" }))
        .catch(() => undefined);
    } else {
      await setPersonalSharedBadge(chromeTabId, valid && metadata.ownership === "user");
    }
  });
}

const PERSONAL_HANDOFF_PREFIX = "mcpV3PersonalHandoff:";
const PERSONAL_NOTIFY_ON_FINISH_KEY = "mcpV3NotifyOnFinish";
const PERSONAL_NOTIFICATION_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAl0lEQVR42u3ayw2AMAwE0ZxomVqpBipACeRj72YscZ93A5tSGKO5zuNueSSj02F6w8Mgo8OXQmbHT0OsCp8CiYofgoiO70ZIA7LE/0Jki/+MkAZkjW9GSAOyx1cRACIBKvGvCAAAAAAAAEAawLsQgE2+Cfw/KdlKsBsy3M7tu9yVX69bHDgsTkw2Rz6LM6vNodvmVwOmcx4kG+wc6mPGcQAAAABJRU5ErkJggg==";

async function readPersonalHandoff(chromeTabId) {
  const key = PERSONAL_HANDOFF_PREFIX + chromeTabId;
  const value = await chrome.storage.session.get(key).catch(() => ({}));
  const handoff = value?.[key];
  return handoff && typeof handoff.reason === "string" ? handoff : undefined;
}

// While the user has the turn in a tab, MCP neither reads nor acts in it. Once
// they hand it back, the next MCP call consumes that answer.
async function refuseDuringPersonalHandoff(operation, input) {
  // A recording can always stop; it records nothing during the user's turn.
  if (typeof input?.tabId !== "string" || operation === "videoStop" ||
      (operation === "wait" && typeof input.forUser === "string")) return;
  let chromeTabId;
  try {
    chromeTabId = chromeTabIdFrom(input.tabId);
  } catch {
    return;
  }
  const handoff = await readPersonalHandoff(chromeTabId);
  if (handoff?.done) await clearPersonalHandoff(chromeTabId);
  else if (handoff) {
    throw coded("EXECUTION_STATE_INVALID", "The user has the turn in this tab (" + handoff.reason +
      "). Call browser_wait with forUser to wait until they hand it back.");
  }
}

// Hands an owned or shared tab to the user for a login, a CAPTCHA or a choice
// only they should make, and waits for the Chrome notification handback.
// The turn is not handed back on a timeout.
async function waitForUser(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId, true);
  let handoff = await readPersonalHandoff(chromeTabId);
  if (handoff?.done) {
    // Handed back after an earlier call timed out.
    await clearPersonalHandoff(chromeTabId);
    return { tabId: input.tabId, completed: true };
  }
  if (!handoff) {
    // The user's turn runs without MCP's debugger on the tab.
    if (await releasePersonalTaskDebugger(chromeTabId) === false) {
      throw coded("BROWSER_WORKER_TIMEOUT", "Chrome debugger retirement has not been confirmed; user handoff not started.");
    }
    handoff = { reason: String(input.forUser).slice(0, 200), startedAt: Date.now() };
    await chrome.storage.session.set({ [PERSONAL_HANDOFF_PREFIX + chromeTabId]: handoff });
    await Promise.resolve(chrome.action?.setBadgeBackgroundColor?.({ tabId: chromeTabId, color: "#d97706" }))
      .catch(() => undefined);
    await Promise.resolve(chrome.action?.setBadgeText?.({ tabId: chromeTabId, text: "VOCÊ" })).catch(() => undefined);
    // Explicit human handoff is reported through the tool and badge, never an execution popup.
  }
  const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(1, Math.min(120000, input.timeoutMs)) : 50000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(Math.min(250, Math.max(1, deadline - Date.now())), signal);
    const current = await readPersonalHandoff(chromeTabId);
    if (!current || current.done) {
      // Without a record the user stopped sharing or the task ended meanwhile.
      if (!current) await requireOwnedMetadata(chromeTabId, true);
      await clearPersonalHandoff(chromeTabId);
      return { tabId: input.tabId, completed: true };
    }
  }
  throw coded("STATE_NOT_REACHED", "The user has not handed the tab back yet (" + handoff.reason +
    "). Call browser_wait with forUser again to keep waiting.");
}

// The user hands the tab back; the answer waits for MCP's next call.
async function resumePersonalHandoff(chromeTabId) {
  const handoff = await readPersonalHandoff(chromeTabId);
  if (!handoff || handoff.done) return false;
  await chrome.storage.session.set({ [PERSONAL_HANDOFF_PREFIX + chromeTabId]: { ...handoff, done: true } });
  await settlePersonalHandoffSignals(chromeTabId);
  send({ type: "wake-event", kind: "handback", tabId: PERSONAL_PREFIX + chromeTabId,
    ...(typeof handoff.reason === "string" ? { reason: handoff.reason } : {}) });
  return true;
}

async function clearPersonalHandoff(chromeTabId) {
  const existed = Boolean(await readPersonalHandoff(chromeTabId));
  await chrome.storage.session.remove(PERSONAL_HANDOFF_PREFIX + chromeTabId).catch(() => undefined);
  if (existed) await settlePersonalHandoffSignals(chromeTabId);
}

async function settlePersonalHandoffSignals(chromeTabId) {
  await Promise.resolve(chrome.notifications?.clear?.("mcp-handoff:" + chromeTabId)).catch(() => undefined);
  const owned = await readOwnedTabs().catch(() => ({}));
  await setPersonalSharedBadge(chromeTabId, owned[String(chromeTabId)]?.ownership === "user");
}

async function notifyPersonalTaskFinished(taskId, closed, released) {
  const value = await chrome.storage.local.get(PERSONAL_NOTIFY_ON_FINISH_KEY).catch(() => ({}));
  if (value?.[PERSONAL_NOTIFY_ON_FINISH_KEY] !== true || closed + released === 0) return;
  await Promise.resolve(chrome.notifications?.create?.("mcp-finished:" + Date.now(), {
    type: "basic", iconUrl: PERSONAL_NOTIFICATION_ICON, title: "O MCP terminou uma tarefa",
    message: (taskId ? "Tarefa " + String(taskId).slice(0, 80) + ": " : "") + closed + " aba(s) fechada(s), " +
      released + " devolvida(s) a você.",
    priority: 0,
  })).catch(() => undefined);
}

// Messages the user writes in the popup for a running task. They stay here
// until the bridge says the agent received them, and go out again after every
// reconnect, so a message is never lost while MCP V3 restarts.
const PERSONAL_TASK_MESSAGES_KEY = "mcpV3TaskMessages";
const PERSONAL_TASK_QUESTIONS_KEY = "mcpV3TaskQuestions";
const PERSONAL_TASK_MESSAGE_LIMIT = 50;
const PERSONAL_TASK_QUESTION_TTL_MS = 30 * 60 * 1000;
const personalTaskMessageQueue = { tail: Promise.resolve() };

function withPersonalTaskMessages(work) {
  const current = personalTaskMessageQueue.tail.then(work);
  personalTaskMessageQueue.tail = current.then(() => undefined, () => undefined);
  return current;
}

async function readPersonalTaskMessages() {
  const value = await chrome.storage.local.get(PERSONAL_TASK_MESSAGES_KEY).catch(() => ({}));
  const messages = value?.[PERSONAL_TASK_MESSAGES_KEY];
  return Array.isArray(messages) ? messages.filter((entry) => typeof entry?.id === "string" && typeof entry.text === "string") : [];
}

async function writePersonalTaskMessages(messages) {
  await chrome.storage.local.set({ [PERSONAL_TASK_MESSAGES_KEY]: messages.slice(-PERSONAL_TASK_MESSAGE_LIMIT) });
}

async function readPersonalTaskQuestions() {
  const value = await chrome.storage.session.get(PERSONAL_TASK_QUESTIONS_KEY).catch(() => ({}));
  const questions = value?.[PERSONAL_TASK_QUESTIONS_KEY];
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) return {};
  const now = Date.now();
  return Object.fromEntries(Object.entries(questions).filter(([, entry]) =>
    typeof entry?.question === "string" && Number.isFinite(entry.askedAt) && now - entry.askedAt < PERSONAL_TASK_QUESTION_TTL_MS));
}

async function pushPersonalTaskMessages() {
  const pending = (await readPersonalTaskMessages()).filter((entry) => !entry.deliveredAt);
  if (pending.length === 0) return;
  send({ type: "task-messages", messages: pending.map(({ id, text, sentAt, taskId, tabIds }) =>
    ({ id, text, sentAt, ...(typeof taskId === "string" ? { taskId } : {}), tabIds: Array.isArray(tabIds) ? tabIds : [] })) });
}

async function markPersonalTaskMessagesDelivered(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const delivered = new Set(ids.filter((id) => typeof id === "string"));
  await withPersonalTaskMessages(async () => {
    const now = new Date().toISOString();
    const messages = await readPersonalTaskMessages();
    await writePersonalTaskMessages(messages.map((entry) =>
      delivered.has(entry.id) && !entry.deliveredAt ? { ...entry, deliveredAt: now } : entry));
  });
}

// The agent asks without ending its turn; ChatGPT handles the answer and Chrome notifies.
async function recordPersonalTaskQuestion(message) {
  if (typeof message.taskId !== "string" || !message.taskId || message.taskId.length > 128 ||
      typeof message.question !== "string" || !message.question.trim()) return;
  const question = message.question.trim().slice(0, 500);
  const questions = await readPersonalTaskQuestions();
  questions[message.taskId] = { question, askedAt: Date.now() };
  await chrome.storage.session.set({ [PERSONAL_TASK_QUESTIONS_KEY]: questions });
  await Promise.resolve(chrome.action?.setBadgeBackgroundColor?.({ color: "#2563eb" })).catch(() => undefined);
  await Promise.resolve(chrome.action?.setBadgeText?.({ text: "?" })).catch(() => undefined);
  // The question stays in the task conversation and extension state, without a popup.
}

async function clearPersonalTaskQuestion(taskId) {
  const questions = await readPersonalTaskQuestions();
  const remaining = taskId === undefined ? {} : { ...questions };
  if (taskId !== undefined) delete remaining[taskId];
  if (Object.keys(remaining).length === Object.keys(questions).length) return;
  await chrome.storage.session.set({ [PERSONAL_TASK_QUESTIONS_KEY]: remaining });
  if (Object.keys(remaining).length === 0) {
    await Promise.resolve(chrome.action?.setBadgeText?.({ text: "" })).catch(() => undefined);
  }
}

// A task message goes to the task of the current tab; otherwise to the task
// that asked the latest open question, or else the task MCP used last.
async function personalTaskMessageTarget(chromeTabId) {
  const owned = await readOwnedTabs().catch(() => ({}));
  const entries = Object.values(owned).filter((entry) => typeof entry?.taskId === "string" && entry.taskId);
  let taskId = Number.isSafeInteger(chromeTabId) ? owned[String(chromeTabId)]?.taskId : undefined;
  const questions = await readPersonalTaskQuestions();
  if (typeof taskId !== "string" || !taskId) {
    const asked = Object.entries(questions).sort(([, left], [, right]) => right.askedAt - left.askedAt)[0];
    taskId = asked?.[0];
  }
  if (typeof taskId !== "string" || !taskId) {
    const latest = entries.filter((entry) => entry.ownership === "mcp")
      .sort((left, right) => String(right.lastUsedAt).localeCompare(String(left.lastUsedAt)))[0];
    taskId = latest?.taskId;
  }
  if (typeof taskId !== "string" || !taskId) return { tabIds: [] };
  const tabs = entries.filter((entry) => entry.taskId === taskId);
  const purpose = tabs.find((entry) => entry.ownership === "mcp" && typeof entry.purpose === "string")?.purpose;
  return { taskId, tabIds: tabs.map((entry) => entry.tabId).filter((tabId) => typeof tabId === "string"),
    ...(typeof purpose === "string" ? { label: purpose.slice(0, 80) } : {}),
    ...(questions[taskId] ? { question: questions[taskId].question } : {}) };
}

async function sendPersonalTaskMessage(chromeTabId, text) {
  const value = typeof text === "string" ? text.trim().slice(0, 2000) : "";
  if (!value) throw Error("empty");
  const target = await personalTaskMessageTarget(chromeTabId);
  const message = { id: "msg_" + crypto.randomUUID(), text: value, sentAt: new Date().toISOString(),
    ...(target.taskId ? { taskId: target.taskId } : {}), tabIds: target.tabIds };
  await withPersonalTaskMessages(async () => {
    await writePersonalTaskMessages([...(await readPersonalTaskMessages()), message]);
  });
  if (target.taskId) await clearPersonalTaskQuestion(target.taskId);
  await pushPersonalTaskMessages();
}

// A message the user wrote in the reply card in the ChatGPT conversation. The
// bridge already holds it; the popup shows it like its own, and it answers
// the task's open question.
async function recordPersonalExternalTaskMessage(raw) {
  if (typeof raw?.id !== "string" || !/^msg_[a-z0-9-]{8,64}$/u.test(raw.id) ||
      typeof raw.text !== "string" || !raw.text.trim() || typeof raw.sentAt !== "string") return;
  const taskId = typeof raw.taskId === "string" && raw.taskId && raw.taskId.length <= 128 ? raw.taskId : undefined;
  const message = { id: raw.id, text: raw.text.slice(0, 2000), sentAt: raw.sentAt,
    ...(taskId ? { taskId } : {}), tabIds: [], source: "chat" };
  const added = await withPersonalTaskMessages(async () => {
    const messages = await readPersonalTaskMessages();
    if (messages.some((entry) => entry.id === message.id)) return false;
    await writePersonalTaskMessages([...messages, message]);
    return true;
  });
  if (!added) return;
  await clearPersonalTaskQuestion(taskId);
}

// What the popup shows: where a message goes, an open question, and the latest messages.
async function personalTaskInboxStatus(chromeTabId) {
  const target = await personalTaskMessageTarget(chromeTabId);
  const recent = (await readPersonalTaskMessages())
    .filter((entry) => !target.taskId || entry.taskId === target.taskId || entry.taskId === undefined)
    .slice(-5)
    .map((entry) => ({ text: entry.text, sentAt: entry.sentAt, delivered: typeof entry.deliveredAt === "string" }));
  return { ...(target.taskId ? { task: target.label ?? target.taskId } : {}),
    ...(target.question ? { question: target.question } : {}), recent };
}

// The companion wakes the ChatGPT conversation by itself (see chat-wake.ts):
// the ChatGPT app for Windows first and, without it, the ChatGPT tab the user
// used last, which only the extension can reach. The popup switch lives here
// and goes to the companion on every connect; the companion sends back what it
// did. Only the companion's own words go into the tab, nothing from a page.
const PERSONAL_WAKE_KEY = "mcpV3ChatWake";
const PERSONAL_WAKE_URLS = ["https://chatgpt.com/*", "https://chat.openai.com/*"];
const PERSONAL_WAKE_HOSTS = ["chatgpt.com", "chat.openai.com"];

async function readPersonalWake() {
  const value = (await chrome.storage.local.get(PERSONAL_WAKE_KEY).catch(() => ({})))?.[PERSONAL_WAKE_KEY];
  return value && typeof value === "object" ? value : {};
}

function isPersonalWakeUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" && PERSONAL_WAKE_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
}

// The ChatGPT tab the user used last; a tab shared with MCP is never one.
async function personalWakeTargetTab() {
  const tabs = await chrome.tabs.query({ url: PERSONAL_WAKE_URLS }).catch(() => []);
  const owned = await readOwnedTabs().catch(() => ({}));
  return tabs.filter((tab) => Number.isSafeInteger(tab.id) && !owned[String(tab.id)] && isPersonalWakeUrl(tab.url))
    .sort((left, right) => (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0))[0];
}

async function setPersonalWakeEnabled(enabled) {
  if (typeof enabled !== "boolean") throw Error("invalid");
  const state = await readPersonalWake();
  await chrome.storage.local.set({ [PERSONAL_WAKE_KEY]: { ...state, disabled: !enabled,
    status: { ...(state.status ?? {}), enabled, ...(enabled ? {} : { waiting: 0, lastError: undefined }) } } });
  sendPersonalWakeSettings(enabled);
}

function sendPersonalWakeSettings(enabled) {
  send({ type: "wake-settings", enabled });
}

async function pushPersonalWakeSettings() {
  sendPersonalWakeSettings((await readPersonalWake()).disabled !== true);
}

async function recordPersonalWakeStatus(status) {
  if (!status || typeof status !== "object") return;
  const state = await readPersonalWake();
  await chrome.storage.local.set({ [PERSONAL_WAKE_KEY]: { ...state, status: {
    waiting: Number.isSafeInteger(status.waiting) ? status.waiting : 0,
    ...(typeof status.lastError === "string" ? { lastError: status.lastError.slice(0, 200) } : {}),
    recent: Array.isArray(status.recent) ? status.recent.slice(-3) : [] } } });
}

// Runs in the ChatGPT tab: is the conversation idle, and can the notice go in?
function personalWakeInspect(text) {
  const busy = Boolean(document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="Parar"]'));
  const composer = document.querySelector("#prompt-textarea") ||
    document.querySelector('form [contenteditable="true"]') || document.querySelector("form textarea");
  if (!composer) return { state: "no-composer" };
  const current = "value" in composer ? composer.value : composer.innerText;
  if (busy) return { state: "busy" };
  if (String(current || "").trim()) return { state: "typing" };
  if (typeof text !== "string") return { state: "idle" };
  composer.focus();
  if ("value" in composer) {
    composer.value = text;
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    document.execCommand("insertText", false, text);
  }
  return new Promise((resolve) => {
    let tries = 0;
    const press = () => {
      const button = document.querySelector('[data-testid="send-button"], #composer-submit-button, button[aria-label*="Send"], button[aria-label*="Enviar"]');
      if (button && !button.disabled) {
        button.click();
        resolve({ state: "sent" });
      } else if (++tries > 20) {
        resolve({ state: "no-send-button" });
      } else {
        setTimeout(press, 100);
      }
    };
    press();
  });
}

// The companion asks to write the notice in the ChatGPT tab used last.
async function wakePersonalChatTab(text) {
  if (typeof text !== "string" || !text.trim() || text.length > 4000) return "failed";
  const tab = await personalWakeTargetTab();
  if (!tab) return "unavailable";
  const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id },
    func: personalWakeInspect, args: [text] }).catch(() => []);
  const outcome = injected?.result?.state;
  return ["sent", "busy", "typing"].includes(outcome) ? outcome : "failed";
}

// What the popup shows about waking ChatGPT.
async function personalWakeStatus() {
  const state = await readPersonalWake();
  const status = state.status ?? {};
  return { enabled: state.disabled !== true, waiting: Number.isSafeInteger(status.waiting) ? status.waiting : 0,
    ...(typeof status.lastError === "string" ? { lastError: status.lastError } : {}),
    recent: Array.isArray(status.recent) ? status.recent : [] };
}

// Retired browser-plan approvals are never consulted or sent to the bridge.
const RETIRED_PLANS_KEY = "mcpV3PersonalPlans";
const RETIRED_REQUIRE_PLAN_KEY = "mcpV3RequirePlan";
const RETIRED_PLAN_RULE_BASE = 7000;
const RETIRED_PLAN_RULE_LIMIT = 1000;


// Clear obsolete Chrome restrictions from earlier extension versions.
async function clearRetiredBrowserPlans() {
  await chrome.storage.session.remove?.(RETIRED_PLANS_KEY)?.catch(() => undefined);
  await chrome.storage.local.remove?.(RETIRED_REQUIRE_PLAN_KEY)?.catch(() => undefined);
  const rules = chrome.declarativeNetRequest;
  if (!rules?.getSessionRules || !rules.updateSessionRules) return;
  const ids = (await rules.getSessionRules()).map((rule) => rule.id)
    .filter((id) => id >= RETIRED_PLAN_RULE_BASE && id < RETIRED_PLAN_RULE_BASE + RETIRED_PLAN_RULE_LIMIT);
  if (ids.length > 0) await rules.updateSessionRules({ removeRuleIds: ids, addRules: [] });
}

async function finalizePersonalDialog(chromeTabId, dismiss) {
  const key = String(chromeTabId);
  const session = personalDialogArms.get(key);
  if (!session || session.closing) return;
  session.closing = true;
  clearTimeout(session.timer);
  chrome.debugger.onEvent.removeListener(session.listener);
  if (dismiss && session.open) {
    await sendScopedPersonalCommand({ tabId: chromeTabId }, "Page.handleJavaScriptDialog", {
      accept: false,
    }).catch(() => undefined);
  }
  if (session.borrowers > 0) return;
  personalDialogArms.delete(key);
  if (session.attached) {
    await chrome.debugger.detach({ tabId: chromeTabId }).catch(() => undefined);
  } else {
    await detachGuardedDebugger({ tabId: chromeTabId }, false).catch(() => undefined);
  }
}

async function observePersonalDialog(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "dialog", false);
  const key = String(chromeTabId);
  const current = personalDialogArms.get(key);
  const describe = (session) => ({
    tabId: input.tabId,
    state: !session || session.closing ? "idle" : session.open ? "open" : "armed",
    ...(session?.open ? { dialogType: session.open.type, message: session.open.message } : {}),
    ...(session && !session.closing ? { expiresAt: session.expiresAt } : {}),
  });
  if (input.action === "inspect") {
    if (current) return describe(current);
    const held = personalTaskDebuggers.get(key)?.dialog;
    return held?.state === "open"
      ? { tabId: input.tabId, state: "open", dialogType: held.dialogType, message: held.message }
      : describe(undefined);
  }
  if (input.action === "cancel") {
    await finalizePersonalDialog(chromeTabId, true);
    return describe(undefined);
  }
  if (input.action === "respond") {
    const held = !current ? personalTaskDebuggers.get(key)?.dialog : undefined;
    if (held?.state === "open" && held.message === input.expectedMessage &&
        ["accept", "dismiss"].includes(input.response)) {
      const tab = await chrome.tabs.get(chromeTabId);
      const observed = personalTaskDebuggers.get(key);
      if (!observed || !tab || (held.url && tab.url !== held.url) ||
          (input.promptText !== undefined && held.dialogType !== "prompt")) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Dialog page or expected input changed.");
      }
      await sendScopedPersonalCommand({ tabId: chromeTabId }, "Page.handleJavaScriptDialog", {
        accept: input.response === "accept",
        ...(input.response === "accept" && held.dialogType === "prompt"
          ? { promptText: input.promptText ?? "" } : {}),
      });
      observed.dialog = undefined;
      return describe(undefined);
    }
    if (!current || current.closing || !current.open ||
        typeof input.expectedMessage !== "string" ||
        current.open.message !== input.expectedMessage) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Dialog is absent or its inspected message changed.");
    }
    if (input.promptText !== undefined && current.open.type !== "prompt") {
      throw coded("INVALID_ARGUMENT", "Prompt text requires a JavaScript prompt dialog.");
    }
    if (!["accept", "dismiss"].includes(input.response)) {
      throw coded("INVALID_ARGUMENT", "A dialog response must be accept or dismiss.");
    }
    const tab = await chrome.tabs.get(chromeTabId);
    if (current.url !== tab.url) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "The dialog page changed since arming.");
    }
    let responded = false;
    try {
      await sendScopedPersonalCommand({ tabId: chromeTabId }, "Page.handleJavaScriptDialog", {
        accept: input.response === "accept",
        ...(input.response === "accept" && current.open.type === "prompt"
          ? { promptText: input.promptText ?? "" } : {}),
      });
      responded = true;
    } finally {
      await finalizePersonalDialog(chromeTabId, !responded);
    }
    return describe(undefined);
  }
  if (input.action !== "arm") throw coded("INVALID_ARGUMENT", "Unknown dialog action.");
  if (current) throw coded("EXECUTION_STATE_INVALID", "A dialog observer is already armed on this tab.");
  if (!chrome.debugger?.onEvent?.addListener || !chrome.debugger?.onEvent?.removeListener) {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger dialog events are unavailable.");
  }
  const target = { tabId: chromeTabId };
  const tab = await chrome.tabs.get(chromeTabId);
  let attached = false;
  let listener;
  let timer;
  try {
    attached = await attachGuardedDebugger(target);
    listener = (source, method, params) => {
      if (source?.tabId !== chromeTabId || method !== "Page.javascriptDialogOpening") return;
      const dialogType = String(params?.type ?? "");
      const message = String(params?.message ?? "");
      const session = personalDialogArms.get(key);
      if (!session || session.closing) return;
      if (!["alert", "confirm", "prompt", "beforeunload"].includes(dialogType) ||
          message.length > 2000) {
        void finalizePersonalDialog(chromeTabId, true);
        return;
      }
      session.open = { type: dialogType, message };
    };
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const session = { attached, url: tab.url, listener, expiresAt, open: undefined,
      borrowers: 0, closing: false, timer: undefined };
    personalDialogArms.set(key, session);
    chrome.debugger.onEvent.addListener(listener);
    await sendScopedPersonalCommand(target, "Page.enable");
    timer = setTimeout(() => { void finalizePersonalDialog(chromeTabId, true); }, 30_000);
    session.timer = timer;
    return describe(session);
  } catch (error) {
    if (timer) clearTimeout(timer);
    personalDialogArms.delete(key);
    if (listener) chrome.debugger.onEvent.removeListener(listener);
    await detachGuardedDebugger(target, attached).catch(() => undefined);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome could not arm its JavaScript dialog observer.");
  }
}

async function resetPersonalViewport(chromeTabId, tabId = "personal:" + chromeTabId, measure = true) {
  const key = String(chromeTabId);
  const session = personalViewportSessions.get(key);
  if (session) {
    if (session.borrowers > 0) {
      throw coded("EXECUTION_STATE_INVALID", "Viewport is still in use by another Chrome debugger operation.");
    }
    const target = { tabId: chromeTabId };
    try {
      await sendScopedPersonalCommand(target, "Emulation.clearDeviceMetricsOverride");
      await sendScopedPersonalCommand(target, "Emulation.setTouchEmulationEnabled", { enabled: false });
      await sendScopedPersonalCommand(target, "Emulation.setEmulatedMedia", { media: "", features: [] });
      await sendScopedPersonalCommand(target, "Emulation.setUserAgentOverride", {
        userAgent: session.original.userAgent, platform: session.original.platform,
      });
    } finally {
      personalViewportSessions.delete(key);
      await detachGuardedDebugger(target, session.attached).catch(() => undefined);
    }
  }
  // Cleanup callers do not need a rendered page; explicit reset does.
  if (!measure) return;
  {
    const [baseline] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: () => ({
        width: window.innerWidth, height: window.innerHeight,
        userAgent: navigator.userAgent, dpr: window.devicePixelRatio,
        colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      }),
    });
    const page = baseline?.result;
    if (!Number.isFinite(page?.width) || !Number.isFinite(page?.height) ||
        page.width < 1 || page.height < 1 || !Number.isFinite(page.dpr) || page.dpr <= 0) {
      throw coded("STATE_NOT_REACHED", "Chrome viewport is not ready. For an MCP-owned tab, use browser_viewport preset=window to recover its surface.");
    }
    return { tabId, width: Math.floor(page.width), height: Math.floor(page.height),
      deviceScaleFactor: page.dpr,
      userAgent: String(page.userAgent ?? "").slice(0, 512),
      mobile: false, touch: false,
      colorScheme: page.colorScheme ?? "no-preference", emulated: false };
  }
}

// A real window resize must never reshape the user's own browsing window, so an
// owned tab that shares a window first moves, unfocused, into a window of its own.
// Later resizes reuse that window, and it closes with the tab.
async function resizePersonalWindow(chromeTabId, input, signal) {
  const width = input.width, height = input.height;
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw coded("INVALID_ARGUMENT", "A window resize requires width and height.");
  }
  if (personalViewportSessions.has(String(chromeTabId))) {
    // A hidden metrics reset can also stop the compositor.
    const [page] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: () => ({ visibility: document.visibilityState }),
    });
    if (page?.result?.visibility !== "visible") {
      throw coded("STATE_NOT_REACHED", "Select the owned tab before resetting its emulation for a window resize. No emulation was dispatched.");
    }
    await resetPersonalViewport(chromeTabId, input.tabId, false);
  }
  const readPage = async () => (await executeOwnedPersonalScript({
    target: { tabId: chromeTabId }, func: () => ({
      width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio,
      userAgent: navigator.userAgent, touch: (navigator.maxTouchPoints || 0) > 0,
      colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    }),
  }))[0]?.result;
  try {
    const before = await readPage();
    const tab = await chrome.tabs.get(chromeTabId);
    const current = await chrome.windows.get(tab.windowId, { populate: true });
    let windowId = tab.windowId;
    if (current.type !== "normal" || (current.tabs || []).length !== 1) {
      // Moving the tab takes it out of its task's group; that move is MCP's, not
      // the user dragging the tab out, so the tab stays owned and is regrouped.
      pendingMcpTabs.add(chromeTabId);
      try {
        const created = await chrome.windows.create({
          tabId: chromeTabId, focused: false, state: "normal", width, height,
        });
        windowId = created.id;
        await regroupMovedPersonalTab(chromeTabId, tab.groupId, windowId);
      } finally {
        pendingMcpTabs.delete(chromeTabId);
      }
    }
    throwIfAborted(signal, "viewport", true);
    const resized = await chrome.windows.update(windowId, { state: "normal", width, height });
    // The page sees the new size asynchronously; wait for it to change and hold,
    // or to hold still when Chrome kept or clamped the size.
    let page;
    let stable = 0;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await delay(50, signal);
      const next = await readPage();
      const valid = Number.isFinite(next?.width) && Number.isFinite(next?.height) &&
        next.width >= 1 && next.height >= 1 && Number.isFinite(next.dpr) && next.dpr > 0;
      if (!valid) { page = undefined; stable = 0; continue; }
      stable = page && next.width === page.width && next.height === page.height && next.dpr === page.dpr ? stable + 1 : 0;
      page = next;
      const changed = before && (page.width !== before.width || page.height !== before.height);
      if ((changed && stable >= 1) || stable >= 4) break;
    }
    if (!page || stable < 1) throw coded("STATE_NOT_REACHED", "Chrome window was resized, but its viewport is not ready. Observe the owned tab before retrying.");
    return { tabId: input.tabId, width: Math.floor(page.width),
      height: Math.floor(page.height), deviceScaleFactor: page.dpr,
      mobile: false, touch: page.touch === true, colorScheme: page.colorScheme,
      userAgent: String(page.userAgent ?? "").slice(0, 512), emulated: false,
      window: { width: Math.max(1, resized.width ?? width), height: Math.max(1, resized.height ?? height) } };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome cannot resize the owned tab's window.");
  }
}

// A tab MCP moved into a window of its own gets a group there styled like its
// task's group, so it still shows as the task's tab and leaves the task only
// when the user drags it out of that group.
async function regroupMovedPersonalTab(chromeTabId, previousGroupId, windowId) {
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    const metadata = owned[String(chromeTabId)];
    if (!metadata || !Number.isInteger(metadata.mcpGroupId) || typeof metadata.taskId !== "string") return;
    let groupId;
    try {
      const style = await chrome.tabGroups.get(previousGroupId).catch(() => undefined);
      groupId = await chrome.tabs.group({ tabIds: chromeTabId, createProperties: { windowId } });
      if (style) await chrome.tabGroups.update(groupId, { title: style.title, color: style.color }).catch(() => undefined);
      await rememberMcpGroup(groupId, metadata.taskId);
    } catch {
      groupId = undefined;
    }
    owned[String(chromeTabId)] = { ...metadata, mcpGroupId: groupId };
    await writeOwnedTabs(owned);
  });
}

async function configurePersonalViewport(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "viewport", false);
  // Chrome can stop producing compositor frames if metrics are changed
  // while hidden. Refuse before modifying the existing debugger session.
  if (input.preset !== "window" &&
      (input.preset !== "reset" || personalViewportSessions.has(String(chromeTabId)))) {
    const [page] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: () => ({ visibility: document.visibilityState }),
    });
    if (page?.result?.visibility !== "visible") {
      throw coded("STATE_NOT_REACHED", "Viewport emulation requires a visible owned tab. Select it explicitly with browser_select_tab before changing or resetting metrics. No emulation was dispatched.");
    }
  }
  if (input.preset === "reset") return resetPersonalViewport(chromeTabId, input.tabId);
  if (input.preset === "window") return resizePersonalWindow(chromeTabId, input, signal);
  const profiles = {
    desktop: { width: 1366, height: 768, dpr: 1, mobile: false, touch: false },
    tablet: { width: 768, height: 1024, dpr: 2, mobile: true, touch: true },
    mobile: { width: 375, height: 812, dpr: 3, mobile: true, touch: true },
    custom: { width: input.width ?? 1280, height: input.height ?? 720,
      dpr: 1, mobile: false, touch: false },
  };
  const profile = profiles[input.preset];
  if (!profile) throw coded("INVALID_ARGUMENT", "Unknown viewport preset.");
  const width = profile.width;
  const height = profile.height;
  const deviceScaleFactor = input.deviceScaleFactor ?? profile.dpr;
  const mobile = profile.mobile;
  const touch = input.touch ?? profile.touch;
  const colorScheme = input.colorScheme ?? "no-preference";
  const key = String(chromeTabId);
  const target = { tabId: chromeTabId };
  let session = personalViewportSessions.get(key);
  const created = !session;
  let attached = false;
  try {
    if (!session) {
      attached = await attachGuardedDebugger(target);
      const evaluation = await sendScopedPersonalCommand(target, "Runtime.evaluate", {
        expression: "({ ua: navigator.userAgent, platform: navigator.platform })",
        returnByValue: true,
      });
      const original = {
        userAgent: String(evaluation?.result?.value?.ua ?? "").slice(0, 512),
        platform: String(evaluation?.result?.value?.platform ?? "").slice(0, 100),
      };
      session = { attached, original, borrowers: 0 };
      personalViewportSessions.set(key, session);
    }
    const chromeVersion = /Chrome\\/([\\d.]+)/u.exec(session.original.userAgent)?.[1];
    const mobileUA = chromeVersion && (input.preset === "mobile" || input.preset === "tablet")
      ? "Mozilla/5.0 (Linux; Android 14; " +
        (input.preset === "mobile" ? "Pixel 7" : "Pixel Tablet") +
        ") AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chromeVersion +
        (input.preset === "mobile" ? " Mobile " : " ") + "Safari/537.36"
      : session.original.userAgent;
    const userAgent = input.userAgent ?? mobileUA;
    await sendScopedPersonalCommand(target, "Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor, mobile, screenWidth: width, screenHeight: height,
    });
    await sendScopedPersonalCommand(target, "Emulation.setTouchEmulationEnabled", {
      enabled: touch, maxTouchPoints: touch ? 5 : 1,
    });
    await sendScopedPersonalCommand(target, "Emulation.setEmulatedMedia", {
      media: "screen", features: [{ name: "prefers-color-scheme", value: colorScheme }],
    });
    await sendScopedPersonalCommand(target, "Emulation.setUserAgentOverride", {
      userAgent, platform: mobile ? "Android" : session.original.platform,
    });
    throwIfAborted(signal, "viewport", true);
    return { tabId: input.tabId, width, height, deviceScaleFactor, mobile, touch,
      colorScheme, userAgent, emulated: true };
  } catch (error) {
    if (created && session) {
      await resetPersonalViewport(chromeTabId, input.tabId, false).catch(() => undefined);
    } else if (created && attached) {
      await chrome.debugger.detach(target).catch(() => undefined);
    }
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome viewport emulation is unavailable.");
  }
}

async function selectOwnedTab(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId, false, true);
  throwIfAborted(signal, "selectTab", false);
  const selected = await chrome.tabs.update(chromeTabId, { active: true });
  const metadata = await requireOwnedMetadata(chromeTabId, false, true);
  return { tab: toBrowserTab(metadata, selected) };
}

async function open(input, signal, requestId) {
  if (CLOUD_MODE && (!cloudPublicOrigin(input.url) || BLOCKED_PRIVATE_ORIGINS.has(cloudPublicOrigin(input.url)) || typeof input.taskId !== "string"))
    throw coded("NAVIGATION_BLOCKED", "Cloud open requires an explicit public HTTPS URL and owner task.");
  const targetUrl = (/^file:/i.test(input.url) ? localHtmlUrl(input.url) : undefined) ??
    (/^chrome:/i.test(input.url) ? personalChromePageUrl(input.url) : undefined) ?? assertPersonalNavigationTarget(input.url);
  if (targetUrl.startsWith("file:") && (!(await chrome.extension?.isAllowedFileSchemeAccess?.()) ||
      !(await chrome.permissions?.contains?.({ origins: ["file:///*"] })))) {
    throw coded("LOCAL_FILE_ACCESS_REQUIRED", "Enable Chrome file URL access for MCP before opening local files.");
  }
  // Every MCP tab belongs to a task. When the caller names none, the tab gets
  // its own task, returned as tab.taskId, so finishing it closes only its tabs.
  const generatedTaskId = typeof input.taskId !== "string";
  const taskId = generatedTaskId ? "task-" + crypto.randomUUID() : input.taskId;
  if (!generatedTaskId) await resumePersonalTask(taskId);

  if (input.reusable) {
    const restored = await withOwnershipLock(async () => {
      const owned = await readOwnedTabs();
      for (const [key, metadata] of Object.entries(owned)) {
        const sameTask = metadata.taskId === taskId;
        if (CLOUD_MODE && (!cloudLive(Number(key)) || cloudLive(Number(key)).origin !== cloudPublicOrigin(targetUrl))) continue;
        if (!sameTask || metadata.ownership !== "mcp" || metadata.localHtmlGrant ||
            metadata.purpose !== (input.purpose ?? targetUrl)) continue;
        const chromeTabId = Number(key);
        const existing = await chrome.tabs.get(chromeTabId).catch(() => undefined);
        if (!existing) {
          delete owned[key];
          continue;
        }
        if (Number.isInteger(metadata.mcpGroupId) && Number.isInteger(existing.groupId) &&
            existing.groupId !== metadata.mcpGroupId) continue;
        await chrome.tabs.update(chromeTabId, { active: true });
        metadata.lastUsedAt = new Date().toISOString();
        owned[key] = metadata;
        await writeOwnedTabs(owned);
        return { tab: toBrowserTab(metadata, existing), restoredFromCache: true };
      }
      await writeOwnedTabs(owned);
      return undefined;
    });
    if (restored) return restored;
  }

  throwIfAborted(signal, "open", false);
  const placement = await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    enforcePersonalTaskTabLimit(owned, taskId);
    return findPersonalTaskPlacement(taskId, owned);
  });
  const tab = await chrome.tabs.create({ url: CLOUD_MODE ? "about:blank" : targetUrl, active: true,
    ...(placement ? { windowId: placement.windowId } : {}) });
  if (typeof tab?.id !== "number") throw coded("INTERNAL_ERROR", "Chrome did not return a tab id.");
  pendingMcpTabs.add(tab.id);
  try {
    return await registerOpenedPersonalTab(tab, input, taskId, generatedTaskId, targetUrl, signal, placement, requestId);
  } finally {
    pendingMcpTabs.delete(tab.id);
  }
}

async function registerOpenedPersonalTab(tab, input, taskId, generatedTaskId, targetUrl, signal, placement, requestId) {
  // Group before the page loads so a slow page never sits outside the MCP group.
  let mcpGroupId;
  try {
    mcpGroupId = await withOwnershipLock(async () =>
      assignMcpTaskGroup(tab.id, taskId, placement, input.purpose ?? targetUrl));
  } catch (error) {
    await chrome.tabs.remove(tab.id).catch(() => undefined);
    throw error;
  }
  if (CLOUD_MODE) {
    try {
      const blank = await chrome.tabs.get(tab.id);
      if (blank.url !== "about:blank" || blank.groupId !== mcpGroupId) throw Error("Cloud tab not registered in exact native group");
      await cloudAuthorize(tab.id, taskId, targetUrl, requestId, signal);
      cloudRequire(tab.id, targetUrl);
      await chrome.tabs.update(tab.id, {url:targetUrl, active:true});
    } catch (error) {
      await cloudQueue(()=>cloudRelease(tab.id)).catch(()=>{});
      await chrome.tabs.remove(tab.id).catch(()=>{});
      throw error;
    }
  }
  try {
    await waitForTabComplete(tab.id, 30000, signal);
  } catch (error) {
    if (signal?.aborted) {
      if (CLOUD_MODE) { await cloudQueue(()=>cloudRelease(tab.id)).catch(()=>{}); await chrome.tabs.remove(tab.id).catch(()=>{}); }
      throw error;
    }
  }
  const now = new Date().toISOString();
  const sticky = input.sticky === true;
  let metadata;
  let refreshed;
  try {
    refreshed = await withOwnershipLock(async () => {
      const current = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (!current) throw coded("TAB_NOT_FOUND", "The personal browser tab no longer exists.");
      if (CLOUD_MODE) cloudRequire(tab.id,current.url);
      const owned = await readOwnedTabs();
      const localHtmlGrant = targetUrl.startsWith("file:") ? await readLocalHtmlGrant(current) : undefined;
      if (localHtmlGrant && (localHtmlGrant.url !== targetUrl || !Number.isInteger(mcpGroupId) || current.groupId !== mcpGroupId)) {
        throw coded("ACTION_BLOCKED_BY_POLICY", "The requested local file or group changed during opening.");
      }
      metadata = {
        ...(localHtmlGrant ? { localHtmlGrant } : {}),
        tabId: PERSONAL_PREFIX + tab.id,
        taskId,
        ...(generatedTaskId ? { generatedTaskId: true } : {}),
        lifecycle: "task-scoped",
        ownership: "mcp",
        purpose: input.purpose ?? targetUrl,
        reusable: sticky ? false : Boolean(input.reusable),
        protected: sticky ? true : Boolean(input.protected),
        sticky,
        ...(sticky ? { lockedUrl: targetUrl } : {}),
        ...(Number.isInteger(mcpGroupId) ? { mcpGroupId } : {}),
        createdAt: now,
        lastUsedAt: now,
        requestedUrl: targetUrl,
      };
      owned[String(tab.id)] = metadata;
      await writeOwnedTabs(owned);
      return current;
    });
  } catch (error) {
    if (CLOUD_MODE) await cloudQueue(()=>cloudRelease(tab.id)).catch(()=>{});
    await chrome.tabs.remove(tab.id).catch(() => undefined);
    throw error;
  }
  return { tab: toBrowserTab(metadata, refreshed) };
}

async function navigate(input, signal, requestId) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  axTargetsByTab.delete(chromeTabId);
  const metadata = await requireOwnedMetadata(chromeTabId, false, true);
  if (metadata.localHtmlGrant) return reloadSharedLocalHtml(chromeTabId, metadata, input, signal);
  const targetUrl = personalChromePageUrl(input.url) ?? assertPersonalNavigationTarget(input.url);
  if (metadata.sticky && metadata.lockedUrl && targetUrl !== metadata.lockedUrl) {
    throw coded("NAVIGATION_BLOCKED", "The sticky personal browser tab cannot navigate away from its locked URL.");
  }
  throwIfAborted(signal, "navigate", false);
  const previous = await chrome.tabs.get(chromeTabId);
  if (CLOUD_MODE && cloudLive(chromeTabId)?.origin !== cloudPublicOrigin(targetUrl)) {
    try {
      await cloudQueue(()=>cloudRelease(chromeTabId));
      await cloudAuthorize(chromeTabId,metadata.taskId,targetUrl,requestId,signal);
    } catch(error) {
      await chrome.tabs.remove(chromeTabId).catch(()=>{});
      throw error;
    }
  }
  if (CLOUD_MODE) cloudRequire(chromeTabId,targetUrl);
  if (!CLOUD_MODE && !personalChromePageUrl(previous.url) && !personalChromePageUrl(targetUrl)) await preservePersonalConsole(chromeTabId, signal);
  await chrome.tabs.update(chromeTabId, { url: targetUrl, active: true });
  let loadConfirmed = false;
  try {
    await waitForTabComplete(chromeTabId, 30000, signal);
    loadConfirmed = true;
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  metadata.lastUsedAt = new Date().toISOString();
  if (!personalChromePageUrl((await chrome.tabs.get(chromeTabId)).url)) await settlePersonalDom(input.tabId, signal);
  metadata.requestedUrl = targetUrl;
  await updateMetadata(chromeTabId, metadata);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!loadConfirmed && tab.status !== "complete") {
    throw coded("NAVIGATION_TIMEOUT", "Chrome has not confirmed page load. Inspect the owned tab before navigating again.");
  }
  return { tab: toBrowserTab(metadata, tab) };
}

// A FRAMESET has no actionable top-level accessibility tree. Surface a bounded
// read-only summary for each scriptable child, without manufacturing top refs.
function describePersonalFrameCompact() {
  const url = location.origin + location.pathname;
  const name = (window.name || "").slice(0, 100);
  const title = (document.title || "").slice(0, 100);
  const items = [];
  for (const element of document.querySelectorAll(
    "a,button,input,select,textarea,summary,[role='button'],[role='menuitem'],[onclick]"
  )) {
    if (items.length >= 30) break;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute("type") || "").toLowerCase();
    const label = (element.getAttribute("aria-label") || element.getAttribute("title") ||
      (tag === "input" ? (["button", "submit", "image"].includes(type) ?
        element.getAttribute("alt") || element.value : element.getAttribute("placeholder")) :
        element.innerText || element.textContent) || "").replace(/\\s+/gu, " ").trim().slice(0, 100);
    if (!label) continue;
    items.push({ role: element.getAttribute("role") || tag, label });
  }
  return { url, name, title, items };
}

async function snapshot(input, signal, reportPhase) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const metadata = await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "snapshot", false);
  // Automatic action observations use compact snapshots. Let panels, dialogs
  // and asynchronous controls settle before capturing their new state.
  if (input.compact === true) {
    reportPhase?.("snapshot-settle");
    await settlePersonalDom(input.tabId, signal);
  }
  reportPhase?.("snapshot-script");
  const generation = crypto.randomUUID().replaceAll("-", "");
  const [injection] = await executeOwnedPersonalScript({
    target: { tabId: chromeTabId },
    func: snapshotPage,
    args: [generation, input.compact === true],
  });
  throwIfAborted(signal, "snapshot", false);
  if (!injection?.result) throw coded("BROWSER_DISCONNECTED", "The page snapshot could not be read.");
  let frameSummary = "";
  reportPhase?.("snapshot-frames");
  const frames = await chrome.webNavigation?.getAllFrames?.({ tabId: chromeTabId }).catch(() => []);
  throwIfAborted(signal, "snapshot", false);
  if (!metadata?.localHtmlGrant && frames?.length > 1) {
    reportPhase?.("snapshot-frame-summary");
    const descriptions = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, allFrames: true }, func: describePersonalFrameCompact,
    }).catch(() => []);
    const children = descriptions.filter((entry) => entry.frameId !== 0 && entry.result).slice(0, 16);
    if (children.length > 0) {
      frameSummary = "\\n\\nThis page has frames (" + children.map((entry) =>
        entry.result.name || String(entry.frameId)).join(", ") +
        "). Use browser_screenshot or browser_dom_index for child-frame actions.\\n" +
        children.map((entry) => "Frame " + JSON.stringify(entry.result.name || String(entry.frameId)) +
          " " + JSON.stringify(entry.result.title || "") + " [" + entry.result.url + "]:\\n" +
          entry.result.items.map((item) => "  Frame control: " + item.role + " " + JSON.stringify(item.label)).join("\\n"))
          .join("\\n");
    }
  }
  throwIfAborted(signal, "snapshot", false);
  let pointTarget;
  if (input.point) {
    reportPhase?.("snapshot-point");
    const [target] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: inspectPointInDocument,
      args: [input.point.x, input.point.y],
    });
    pointTarget = target?.result;
  }
  throwIfAborted(signal, "snapshot", false);
  axTargetsByTab.delete(chromeTabId);
  if (input.includeAccessibility) reportPhase?.("snapshot-ax");
  const native = input.includeAccessibility && !metadata?.localHtmlGrant
    ? await readNativeAccessibility(chromeTabId, injection.result.url, injection.result.pageInstanceId, signal)
    : undefined;
  const nativeRefs = native?.refs ?? [];
  return {
    tabId: input.tabId,
    url: injection.result.url,
    ...(injection.result.title ? { title: injection.result.title } : {}),
    ...(injection.result.pageInstanceId ? { pageInstanceId: injection.result.pageInstanceId } : {}),
    ...(frameSummary ? { frameSummary: frameSummary.slice(0, 100000) } : {}),
    content: frameSummary + injection.result.content + (nativeRefs.length
      ? "\\n\\nNative accessibility controls:\\n" +
        nativeRefs.map((r) => "- " + r.role + " " + JSON.stringify(r.name) + " [ref=" + r.ref + "]").join("\\n")
      : ""),
    refs: [...injection.result.refs,
      ...(pointTarget && !injection.result.refs.some((item) => item.ref === pointTarget.ref)
        ? [pointTarget] : []), ...nativeRefs],
    ...(injection.result.truncated === true ? { truncated: true } : {}),
    ...(pointTarget ? { pointTarget } : {}),
    ...(native ? { accessibility: native.summary } : {}),
  };
}

/**
 * Native AX observation returns bounded semantic data and privately bound main-frame refs.
 * OOPIF AX targets remain unavailable until session-qualified action routing is implemented.
 */
async function readNativeAccessibility(chromeTabId, expectedUrl, pageInstanceId, signal) {
  const target = { tabId: chromeTabId };
  let attached = false;
  try {
    throwIfAborted(signal, "snapshot", false);
    attached = await attachGuardedDebugger(target);
    await sendScopedPersonalCommand(target, "Accessibility.enable");
    throwIfAborted(signal, "snapshot", false);
    const tree = await sendScopedPersonalCommand(target, "Accessibility.getFullAXTree");
    const frames = await sendScopedPersonalCommand(target, "Page.getFrameTree");
    const result = summarizeCdpAccessibility(tree, frames);
    const refs = [];
    const targets = new Map();
    const roles = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "tab", "switch", "slider", "spinbutton"]);
    for (const node of (Array.isArray(tree?.nodes) ? tree.nodes : []).slice(0, 1500)) {
      const role = node?.role?.value;
      const name = node?.name?.value;
      const backendDOMNodeId = node?.backendDOMNodeId;
      if (node.ignored || !roles.has(role) || !Number.isInteger(backendDOMNodeId) ||
          backendDOMNodeId < 1 || typeof name !== "string") continue;
      if (refs.length >= 500) break;
      const ref = "ax-" + crypto.randomUUID().replaceAll("-", "") + "-" + (refs.length + 1);
      const normalized = name.replace(/\\s+/gu, " ").trim().slice(0, 500);
      targets.set(ref, { backendDOMNodeId, role, name: normalized });
      refs.push({ ref, role, name: normalized });
    }
    const current = await chrome.tabs.get(chromeTabId);
    if (!current || current.url !== expectedUrl) {
      throw coded("BROWSER_DISCONNECTED", "Chrome navigated during accessibility observation; capture a fresh snapshot.");
    }
    throwIfAborted(signal, "snapshot", false);
    if (pageInstanceId) {
      axTargetsByTab.set(chromeTabId, {
        url: expectedUrl, pageInstanceId, targets,
      });
    }
    return { summary: result, refs: pageInstanceId ? refs : [] };
  } catch (error) {
    if (signal?.aborted) throw cancellationError("snapshot", signal, false);
    if (error && typeof error.code === "string") throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Native Chrome accessibility requires available debugger access on this MCP-owned tab.");
  } finally {
    await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

async function evaluatePage(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const current = await chrome.tabs.get(chromeTabId);
  if (!input.guard || input.guard.url !== current.url || input.ref) {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome page evaluation requires a current page guard and no ref.");
  }
  throwIfAborted(signal, "evaluate", false);
  const source = String(input.function || "").trim();
  if (!/^(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)/u.test(source)) {
    throw coded("INVALID_ARGUMENT", "Evaluation must contain a JavaScript function expression.");
  }
  const target = { tabId: chromeTabId };
  let attached = false;
  try {
    attached = await attachGuardedDebugger(target);
    await requireOwnedMetadata(chromeTabId);
    const output = await sendScopedPersonalCommand(target, "Runtime.evaluate", {
      // Evaluate in the ordinary page world, never the extension's
      // privileged isolated world. Check the URL inside the same evaluation.
      expression: "(() => { if (location.href !== " + JSON.stringify(current.url) +
        ") throw Error('Page changed'); return (" + source + ")(); })()",
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
      timeout: 10000,
    });
    if (output?.exceptionDetails || !output?.result || output.result.subtype === "undefined") {
      throw coded("INVALID_ARGUMENT", "Chrome evaluation did not return serializable JSON.");
    }
    const value = output?.result?.value ?? null;
    if (JSON.stringify(value).length > 262144) {
      throw coded("LIMIT_EXCEEDED", "Chrome evaluation exceeded 256 KiB.");
    }
    return { tabId: input.tabId, value };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

async function resolveGuardedAxPoint(chromeTabId, ref, guard, target, focus) {
  const record = axTargetsByTab.get(chromeTabId);
  const bound = record?.targets.get(ref);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!record || !bound || !guard || guard.url !== record.url ||
      tab.url !== record.url || guard.ref !== ref ||
      guard.role !== bound.role || guard.name !== bound.name) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The native accessibility reference is stale or not authorized.");
  }
  const [page] = await executeOwnedPersonalScript({
    target: { tabId: chromeTabId },
    func: () => globalThis.__mcpV3PageInstanceId ?? null,
  });
  if (page?.result !== record.pageInstanceId) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The Chrome document changed since the accessibility snapshot.");
  }
  if (focus && !["textbox", "searchbox", "spinbutton", "combobox"].includes(bound.role)) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Native accessibility reference is not an editable field.");
  }
  await sendScopedPersonalCommand(target, "Accessibility.enable");
  const refreshed = await sendScopedPersonalCommand(target, "Accessibility.getPartialAXTree", {
    backendNodeId: bound.backendDOMNodeId, fetchRelatives: false,
  });
  const current = (refreshed?.nodes ?? []).find((node) => node.backendDOMNodeId === bound.backendDOMNodeId);
  if (!current || current.ignored || current.role?.value !== bound.role ||
      String(current.name?.value ?? "").replace(/\\s+/gu, " ").trim().slice(0, 500) !== bound.name) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The native accessibility control changed.");
  }
  const box = await sendScopedPersonalCommand(target, "DOM.getBoxModel", {
    backendNodeId: bound.backendDOMNodeId,
  });
  const quad = box?.model?.content;
  if (!Array.isArray(quad) || quad.length !== 8 || quad.some((n) => !Number.isFinite(n))) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The native accessibility control is not visible.");
  }
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  const metrics = await sendScopedPersonalCommand(target, "Page.getLayoutMetrics");
  const viewport = metrics?.cssVisualViewport ?? metrics?.visualViewport;
  if (!viewport || x < 0 || y < 0 || x >= viewport.clientWidth || y >= viewport.clientHeight) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The native accessibility target is outside the viewport.");
  }
  const hit = await sendScopedPersonalCommand(target, "DOM.getNodeForLocation", {
    x: Math.round(x), y: Math.round(y), ignorePointerEventsNone: true,
  });
  if (hit?.backendNodeId !== bound.backendDOMNodeId) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The native accessibility target is obscured or changed.");
  }
  return { x, y };
}

function probePersonalPixelTarget(x, y, expectedUrl) {
  if (location.href !== expectedUrl) return { stale: true };
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
      x >= innerWidth || y >= innerHeight) return { outside: true };
  const hit = document.elementFromPoint(x, y);
  if (!hit) return { empty: true };
  globalThis.__mcpV3PixelHitRefs ??= new WeakMap();
  const hitId = globalThis.__mcpV3PixelHitRefs.get(hit) ??
    (globalThis.__mcpV3NextPixelHitId = (globalThis.__mcpV3NextPixelHitId || 0) + 1);
  globalThis.__mcpV3PixelHitRefs.set(hit, hitId);
  return { x, y, width: innerWidth, height: innerHeight, hitId };
}

// Read-only hit-test down same-origin FRAMESET/iframe documents. An opaque,
// ambiguous or cross-origin target is never approved by semantic classification.
function inspectPersonalPixelSemanticTarget(expectedUrl, x, y) {
  if (location.href !== expectedUrl) return { stale: true };
  if (!Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { unknown: true };
  let doc = document;
  let px = x;
  let py = y;
  const frames = [];
  for (let depth = 0; depth < 16; depth += 1) {
    const hit = doc.elementFromPoint(px, py);
    if (!hit) return { unknown: true };
    const tag = hit.tagName?.toLowerCase();
    if (tag === "frame" || tag === "iframe") {
      let child;
      try { child = hit.contentDocument; } catch { return { unknown: true }; }
      if (!child || child.readyState === "loading") return { unknown: true };
      const rect = hit.getBoundingClientRect();
      const style = doc.defaultView.getComputedStyle(hit);
      // As in probePersonalChildFramePoint, compare the visual border box to
      // integer layout dimensions with tolerance for Chrome's fractional rounding.
      if (style.transform !== "none" || rect.width <= 0 || rect.height <= 0 ||
          !(Math.abs(rect.width - hit.offsetWidth) <= 2 &&
            Math.abs(rect.height - hit.offsetHeight) <= 2)) return { unknown: true };
      px -= rect.left + hit.clientLeft + (parseFloat(style.paddingLeft) || 0);
      py -= rect.top + hit.clientTop + (parseFloat(style.paddingTop) || 0);
      const viewport = child.defaultView;
      if (!viewport || !(px >= 0 && py >= 0 && px < viewport.innerWidth && py < viewport.innerHeight)) {
        return { unknown: true };
      }
      frames.push((hit.getAttribute("name") || hit.id || String(frames.length)).slice(0, 100));
      doc = child;
      continue;
    }
    const element = hit.closest?.("a,button,input,summary,[onclick],[role='button'],[role='link'],[role='menuitem'],[tabindex]") || null;
    if (!element || !element.isConnected || element.disabled ||
        element.getAttribute("aria-disabled") === "true") return { unknown: true };
    const controlTag = element.tagName.toLowerCase();
    const type = (element.getAttribute("type") || "").toLowerCase();
    const name = (element.getAttribute("aria-label") || element.getAttribute("title") ||
      ((controlTag === "input") ? (["submit", "button", "image"].includes(type)
        ? element.value || element.getAttribute("alt") : element.getAttribute("placeholder")) :
        element.innerText || element.textContent) || "").replace(/\\s+/gu, " ").trim().slice(0, 200);
    if (!name) return { unknown: true };
    const role = element.getAttribute("role") || (controlTag === "a" ? "link" : type ? controlTag + ":" + type : controlTag);
    const form = element.form || element.closest("form");
    const submitLike = type === "submit" || type === "image" ||
      (controlTag === "button" && (!type || type === "submit") && Boolean(form));
    globalThis.__mcpV3SemanticPixelElements ??= new WeakMap();
    let elementToken = globalThis.__mcpV3SemanticPixelElements.get(element);
    if (!elementToken) {
      // randomUUID is secure-context-only; legacy HTTP frames still expose getRandomValues.
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      elementToken = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
      globalThis.__mcpV3SemanticPixelElements.set(element, elementToken);
    }
    const frameUrl = doc.location.origin + doc.location.pathname;
    return { frame: frames.join(" > ").slice(0, 200), role: role.slice(0, 100), name,
      tag: controlTag, type, submitLike, elementToken, frameUrl: frameUrl.slice(0, 2048),
      frameTitle: (doc.title || "").slice(0, 200),
      formMethod: form ? (element.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase().slice(0, 20) : "" };
  }
  return { unknown: true };
}

// The validated transport schema can reorder descriptor properties. Bind every
// field and reject extra or missing fields, regardless of serialization order.
function samePersonalPixelSemanticTarget(actual, expected) {
  if (!actual || !expected) return false;
  const keys = Object.keys(expected);
  return keys.length === Object.keys(actual).length &&
    keys.every((key) => Object.hasOwn(actual, key) && actual[key] === expected[key]);
}

async function click(input, signal, reportPhase) {
  reportPhase?.("click-preflight");
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "click", false);
  if (input.phase === "inspect-pixel") {
    const tab = await chrome.tabs.get(chromeTabId);
    if (input.guard?.url !== tab.url) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Pixel preflight requires the observed tab URL.");
    }
    const [probe] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: inspectPersonalPixelSemanticTarget,
      args: [tab.url, input.x, input.y],
    });
    return { tabId: input.tabId, completed: true,
      ...(probe?.result && !probe.result.unknown && !probe.result.stale
        ? { inspected: probe.result } : {}) };
  }
  const pixel = input.ref === undefined && input.guard?.pixel === true &&
    input.guard.x === input.x && input.guard.y === input.y;
  if (!input.guard || (!pixel && (!input.ref || input.guard.ref !== input.ref))) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Chrome interaction requires a bound element or pixel guard.");
  }
  let point;
  if (pixel) {
    const tab = await chrome.tabs.get(chromeTabId);
    if (tab.url !== input.guard.url) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "The Chrome page changed since the confirmed screenshot.");
    }
    const [injection] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId },
      func: probePersonalPixelTarget,
      args: [input.x, input.y, input.guard.url],
    });
    point = injection?.result;
    if (!point || point.stale || point.outside || point.empty) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Pixel target is stale, empty or outside the observed page.");
    }
    if (input.guard.inspected) {
      const [semantic] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: inspectPersonalPixelSemanticTarget,
        args: [input.guard.url, input.x, input.y],
      });
      if (!samePersonalPixelSemanticTarget(semantic?.result, input.guard.inspected)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The classified pixel target changed before dispatch.");
      }
    }
  } else if (!input.ref.startsWith("ax-")) {
    const [injection] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId },
      func: probeGuardedElement,
      args: [input.ref, input.guard, false, input.x ?? null, input.y ?? null],
    });
    point = injection?.result;
    if (point?.error === "viewport_not_ready") throw coded("STATE_NOT_REACHED", "Chrome click viewport is not ready. For an MCP-owned tab, use browser_viewport preset=window to recover its surface. No click was dispatched.");
    if (!point || point.error) throw coded("BROWSER_CONFIRMATION_INVALID", "Target preflight: " + (["stale_page", "stale_ref", "target_changed", "not_editable", "not_visible", "point_outside_target", "obscured"].includes(point?.error) ? point.error : "unavailable") + ". No click was dispatched.");
  }
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  const onInterrupted = value => { interrupted = value; };
  try {
    reportPhase?.("debugger-attach");
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    throwIfAborted(signal, "click", false);
    if (!pixel && input.ref.startsWith("ax-")) point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, false);
    else point = await revalidatePersonalClickAfterAttach(chromeTabId, target, input, point, pixel, attached, signal);
    if (pixel && input.guard.inspected) {
      const [semantic] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: inspectPersonalPixelSemanticTarget,
        args: [input.guard.url, input.x, input.y],
      });
      if (!samePersonalPixelSemanticTarget(semantic?.result, input.guard.inspected)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The classified pixel target changed after debugger attachment.");
      }
    }
    const button = input.button ?? "left";
    const clickCount = input.clickCount ?? 1;
    const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
    const modifiers = (input.modifiers ?? []).reduce((mask, part) => mask | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[part] ?? 0), 0);
    const clickStartedAt = Date.now();
    throwIfAborted(signal, "click", false);
    await assertCloudDisplayedFrame(input,chromeTabId);
    throwIfAborted(signal,"click",false);
    reportPhase?.("cdp-move");
    await waitPersonalInputAcknowledgement(sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: point.x, y: point.y, modifiers,
    }), signal, "click", onInterrupted);
    reportPhase?.("click-revalidate");
    if (input.expect) {
      const observed = await readPersonalWaitState(chromeTabId, input.expect, 0, 3000, signal);
      throwIfAborted(signal, "click", false);
      if (observed !== false) {
        throw coded("STATE_NOT_REACHED", "Expected state already present or unavailable. No click was dispatched.");
      }
    }
    // Hover handlers can replace the hit target. Bind the final click to the
    // exact observed element, not merely a matching label in the same frame.
    if (pixel && input.guard.inspected) {
      const [semantic] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: inspectPersonalPixelSemanticTarget,
        args: [input.guard.url, input.x, input.y],
      });
      if (!samePersonalPixelSemanticTarget(semantic?.result, input.guard.inspected)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The classified pixel target changed after hover.");
      }
    } else if (!pixel && input.ref.startsWith("ax-")) {
      const current = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, false);
      if (current.x !== point.x || current.y !== point.y) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The accessibility target moved after hover. No click was dispatched.");
      }
    } else {
      const [check] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId },
        func: pixel ? probePersonalPixelTarget : probeGuardedElement,
        args: pixel ? [point.x, point.y, input.guard.url] :
          [input.ref, input.guard, false, point.x, point.y, true],
      });
      const current = check?.result;
      if (!current || current.error || current.stale || current.outside || current.empty ||
          current.x !== point.x || current.y !== point.y ||
          (pixel && point.hitId !== undefined && current.hitId !== point.hitId)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The target changed after hover. No click was dispatched.");
      }
    }
    await assertCloudDisplayedFrame(input,chromeTabId);
    throwIfAborted(signal, "click", false);
    reportPhase?.("cdp-press");
    await waitPersonalInputAcknowledgement(sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed", x: point.x, y: point.y, button, buttons, clickCount, modifiers,
    }), signal, "click", onInterrupted);
    // The dialog may interrupt the release; neither path proves the effect.
    let notify;
    const opened = new Promise((resolve) => { notify = resolve; });
    if (held) held.dialogWaiter = notify;
    try {
      reportPhase?.("cdp-release");
      const released = sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: point.x, y: point.y, button, buttons: 0, clickCount, modifiers,
      });
      await waitPersonalInputAcknowledgement(released, signal, "click", onInterrupted, opened);
      if (held?.dialogHandling && held.dialog?.at >= clickStartedAt) {
        await waitPersonalInputAcknowledgement(held.dialogHandling, signal, "click", onInterrupted);
      }
    } finally {
      if (held?.dialogWaiter === notify) delete held.dialogWaiter;
    }
    const dialog = held?.dialog;
    let verified = false;
    if (input.expect && dialog?.state !== "open") {
      reportPhase?.("click-postcondition");
      try {
        await wait({ tabId: input.tabId, ...input.expect, timeoutMs: input.expect.timeoutMs ?? 3000 }, signal);
        verified = true;
      } catch { /* The click was dispatched; never retry because observation failed. */ }
    }
    return { tabId: input.tabId, completed: true,
      // Dispatch alone cannot prove the application accepted the action.
      unverified: !verified,
      ...(dialog && dialog.at >= clickStartedAt ? { dialog: {
        state: dialog.state, dialogType: dialog.dialogType, message: dialog.message,
      } } : {}),
      ...(pixel && input.guard.inspected ? { clicked: {
        frame: input.guard.inspected.frame, role: input.guard.inspected.role,
        name: input.guard.inspected.name,
      } } : {}) };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    reportPhase?.("debugger-detach");
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted);
    else await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

async function hover(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const pixel = !input.ref && input.guard?.pixel === true &&
    input.guard.x === input.x && input.guard.y === input.y;
  if (!input.guard || (!pixel && input.guard.ref !== input.ref)) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Hover requires a bound reference or screenshot pixel.");
  }
  let point;
  if (pixel) {
    const tab = await chrome.tabs.get(chromeTabId);
    if (tab.url !== input.guard.url) throw coded("BROWSER_CONFIRMATION_INVALID", "Page changed before hover.");
    const [probe] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: probePersonalPixelTarget,
      args: [input.x, input.y, input.guard.url],
    });
    point = probe?.result;
    if (!point || point.stale || point.outside || point.empty) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Hover pixel is stale or outside the viewport.");
    }
  } else if (!input.ref.startsWith("ax-")) {
    const [injection] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: probeGuardedElement,
      args: [input.ref, input.guard, false, input.x ?? null, input.y ?? null],
    });
    point = injection?.result;
    if (!point || point.error) throw coded("BROWSER_CONFIRMATION_INVALID", "Hover reference is stale or obscured.");
  }
  throwIfAborted(signal, "hover", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  try {
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    if (!pixel && input.ref.startsWith("ax-")) {
      point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, false);
    } else if (pixel) {
      point = await revalidatePersonalClickAfterAttach(chromeTabId, target, input,
        point, pixel, attached, signal);
    }
    throwIfAborted(signal, "hover", false);
    const pending = sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: point.x, y: point.y, button: "none",
    });
    await waitPersonalInputAcknowledgement(pending, signal, "hover", value => { interrupted = value; });
    return { tabId: input.tabId, completed: true };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted);
    else await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

async function drag(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const resolve = async (endpoint, guard) => {
    if (!endpoint || !guard) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Drag requires a bound source and destination.");
    }
    if (!endpoint.ref) {
      if (!guard.pixel || endpoint.x !== guard.x || endpoint.y !== guard.y) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Physical drag endpoint is not bound to its confirmation.");
      }
      const tab = await chrome.tabs.get(chromeTabId);
      if (tab.url !== guard.url) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The page changed since the pixel drag screenshot.");
      }
      const [probe] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId },
        func: probePersonalPixelTarget,
        args: [endpoint.x, endpoint.y, guard.url],
      });
      if (!Number.isInteger(probe?.result?.x) || !Number.isInteger(probe?.result?.y)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Physical drag endpoint is stale, empty or outside the viewport.");
      }
      return probe.result;
    }
    if (guard.ref !== endpoint.ref) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Drag reference changed since the snapshot.");
    }
    if (endpoint.ref.startsWith("ax-")) return undefined;
    const [probe] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId },
      func: probeGuardedElement,
      args: [endpoint.ref, guard, false, endpoint.x ?? null, endpoint.y ?? null],
    });
    if (!probe?.result || probe.result.error) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Drag endpoint is stale, obscured or outside its observed control.");
    }
    return probe.result;
  };
  let from = await resolve(input.from, input.fromGuard);
  let to = await resolve(input.to, input.toGuard);
  const steps = input.steps ?? 10;
  if (!Number.isInteger(steps) || steps < 2 || steps > 40) {
    throw coded("INVALID_ARGUMENT", "Drag requires 2 to 40 movement steps.");
  }
  throwIfAborted(signal, "drag", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  const sendInput = (method, params) => {
    throwIfAborted(signal, "drag", pressed);
    return waitPersonalInputAcknowledgement(
      sendScopedPersonalCommand(target, method, params), signal, "drag",
      value => { interrupted = value; });
  };
  let pressed = false;
  let intercepting = false;
  let dragData;
  // A native HTML5 drag would enter the OS drag loop, which ignores further
  // CDP mouse input in a real window; intercept it and deliver drag events.
  const onDragIntercepted = (source, method, params) => {
    if (source?.tabId === chromeTabId && method === "Input.dragIntercepted") dragData = params?.data;
  };
  try {
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    if (input.from.ref?.startsWith("ax-")) from = await resolveGuardedAxPoint(
      chromeTabId, input.from.ref, input.fromGuard, target, false,
    );
    if (input.to.ref?.startsWith("ax-")) to = await resolveGuardedAxPoint(
      chromeTabId, input.to.ref, input.toGuard, target, false,
    );
    // A fresh attach shows Chrome's debugging infobar, which resizes the page
    // and cancels a press already in progress; start once the viewport settles
    // and measure the endpoints again in case the layout moved.
    if (attached || takeFreshPersonalDebugger(target)) {
      await settlePersonalViewport(target, signal);
      if (!input.from.ref?.startsWith("ax-")) from = await resolve(input.from, input.fromGuard);
      if (!input.to.ref?.startsWith("ax-")) to = await resolve(input.to, input.toGuard);
    }
    chrome.debugger.onEvent?.addListener?.(onDragIntercepted);
    await sendInput("Input.setInterceptDrags", { enabled: true });
    intercepting = true;
    await sendInput("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: from.x, y: from.y, button: "none",
    });
    await sendInput("Input.dispatchMouseEvent", {
      type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1,
    });
    pressed = true;
    for (let i = 1; i <= steps; i += 1) {
      throwIfAborted(signal, "drag", true);
      const progress = i / steps;
      await sendInput("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: from.x + (to.x - from.x) * progress,
        y: from.y + (to.y - from.y) * progress,
        buttons: 1, button: "left",
      });
      if (dragData) break;
    }
    for (let wait = 0; !dragData && wait < 6; wait += 1) await delay(50, signal);
    if (dragData) {
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await sendInput("Input.dispatchDragEvent", {
          type, x: to.x, y: to.y, data: dragData,
        });
      }
    }
    await sendInput("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1,
    });
    pressed = false;
    return { tabId: input.tabId, completed: true };
  } catch (error) {
    // A partial drag may still be active even if the last command was
    // acknowledged. Do not finish it at the destination as cleanup.
    if (pressed && !interrupted) interrupted = Promise.resolve();
    if (interrupted) throw coded("EXECUTION_OUTCOME_UNKNOWN", "CDP drag interrupted; inspect the page before another mutation.");
    if (signal?.aborted) throw cancellationError("drag", signal, false);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable for drag-and-drop.");
  } finally {
    chrome.debugger.onEvent?.removeListener?.(onDragIntercepted);
    if (interrupted) {
      await recoverInterruptedPersonalInput(target, attached, held, interrupted, undefined, true);
    } else {
      try {
        if (intercepting) {
          await waitPersonalInputAcknowledgement(
            sendScopedPersonalCommand(target, "Input.setInterceptDrags", { enabled: false }),
            signal, "drag", value => { interrupted = value; });
        }
      } catch {
        await recoverInterruptedPersonalInput(target, attached, held, interrupted ?? Promise.resolve(), undefined, true);
        throw coded("EXECUTION_OUTCOME_UNKNOWN", "CDP drag cleanup not confirmed; inspect the page before another mutation.");
      }
      await detachGuardedDebugger(target, attached).catch(() => undefined);
    }
  }
}

// Waits (at most 800 ms) until the layout viewport keeps one size for three
// consecutive reads 50 ms apart.
async function settlePersonalViewport(target, signal) {
  const read = async () => {
    const metrics = await sendScopedPersonalCommand(target, "Page.getLayoutMetrics").catch(() => undefined);
    const viewport = metrics?.cssLayoutViewport;
    return viewport ? viewport.clientWidth + "x" + viewport.clientHeight : "";
  };
  let previous = await read();
  let stable = 0;
  for (let attempt = 0; attempt < 16 && stable < 3; attempt += 1) {
    await delay(50, signal);
    const current = await read();
    stable = current === previous ? stable + 1 : 0;
    previous = current;
  }
}

// Bound the acknowledgement, not the native effect. An interrupted command
// must never be sent again merely because its reply was not observed.
async function waitPersonalInputAcknowledgement(pending, signal, operation, onInterrupted, alternative) {
  let timer;
  let onAbort;
  try {
    const limit = new Promise((_, reject) => {
      onAbort = () => {
        onInterrupted(pending);
        reject(coded("EXECUTION_OUTCOME_UNKNOWN", "CDP " + operation + " acknowledgement unavailable; inspect before another mutation."));
      };
      timer = setTimeout(onAbort, 8000);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    await Promise.race(alternative ? [pending, limit, alternative] : [pending, limit]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// A native input whose reply never arrives may still have affected the page. Fence
// that tab until the old command settles or its exact debugger is detached.
// Shared sessions are not torn down just to recover a task-owned input.
async function recoverInterruptedPersonalInput(target, attached, held, pending, cleanup, requireDetach = false) {
  const key = String(target.tabId);
  const fences = globalThis.__mcpV3PersonalPendingInput;
  const fence = {};
  fences.set(key, fence);
  let settled = false;
  let cleaned = false;
  const clear = () => {
    if (settled && cleaned && fences.get(key) === fence) fences.delete(key);
  };
  const finished = () => { if (!requireDetach) settled = true; clear(); };
  fence.detached = () => { settled = true; clear(); };
  void pending.then(finished, finished);
  const recovery = (async () => {
    try {
      await detachGuardedDebugger(target, attached);
      if (attached) settled = true;
      else if (held && held.dialog?.state !== "open" && globalThis.__mcpV3PersonalTaskDebuggers?.get(key) === held &&
          !globalThis.__mcpV3PersonalViewportSessions?.has(key) &&
          !globalThis.__mcpV3PersonalDialogArms?.has(key) &&
          !globalThis.__mcpV3PersonalNetworkCaptures?.has(key) &&
          !globalThis.__mcpV3PersonalRecordings?.has(key)) {
        if (await releasePersonalTaskDebugger(target.tabId)) settled = true;
      }
    } catch { /* An unconfirmed detach does not lift the fence. */ }
    finally {
      try { if (cleanup) await cleanup(); }
      catch { /* Cleanup failure must not hide the original interruption. */ }
      finally { cleaned = true; clear(); }
    }
  })();
  // Keep the serialized queue bounded even if Chrome also stalls on detach.
  // The fence remains until safe recovery, not merely until this timer fires.
  let timer;
  try {
    await Promise.race([recovery, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
  } finally { clearTimeout(timer); }
}

async function scroll(input, signal, reportPhase) {
  reportPhase?.("scroll-preflight");
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  // Native wheel acknowledgements can stall for inactive tabs. Never steal
  // focus: selection remains an explicit operation on an authorized tab.
  const requireScrollReady = (tab) => {
    if (!input.guard || tab.url !== input.guard.url ||
        (tab.pendingUrl && tab.pendingUrl !== tab.url) || (input.ref && input.guard.ref !== input.ref)) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Scroll requires a guard from the current page.");
    }
    if (tab.active !== true) {
      throw coded("STATE_NOT_REACHED", "Select the tab with browser_select_tab before scrolling. No wheel was dispatched.");
    }
  };
  requireScrollReady(await chrome.tabs.get(chromeTabId));
  let point;
  if (input.ref && !input.ref.startsWith("ax-")) {
    const [injection] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId },
      func: probeGuardedElement,
      args: [input.ref, input.guard, false],
    });
    point = injection?.result;
    if (!point || point.error) throw coded("BROWSER_CONFIRMATION_INVALID", "Scroll target is stale or obscured.");
  } else if (!input.ref) {
    // A newly activated headful tab can briefly have an empty CSS viewport.
    // Poll only geometry, never replay the wheel event, and bind every probe
    // to the guarded page before accepting a point.
    for (let attempt = 0; attempt <= 20; attempt += 1) {
      throwIfAborted(signal, "scroll", false);
      const [injection] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId },
        func: (x, y, expectedUrl) => {
          if (location.href !== expectedUrl) return { stale: true };
          if (!(innerWidth > 0 && innerHeight > 0)) return { unsized: true };
          const px = x ?? Math.floor(innerWidth / 2);
          const py = y ?? Math.floor(innerHeight / 2);
          if (!Number.isInteger(px) || !Number.isInteger(py) ||
              px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) return null;
          return { x: px, y: py };
        },
        args: [input.x ?? null, input.y ?? null, input.guard.url],
      });
      const observed = injection?.result;
      if (observed?.stale) throw coded("BROWSER_CONFIRMATION_INVALID", "Scroll page changed before dispatch.");
      if (observed?.unsized) {
        if (attempt === 20) throw coded("STATE_NOT_REACHED", "Scroll viewport is not ready. Observe the tab before retrying.");
        await delay(100, signal);
        continue;
      }
      if (!observed) throw coded("INVALID_ARGUMENT", "Scroll coordinates are outside the current CSS viewport.");
      point = observed;
      break;
    }
  }
  throwIfAborted(signal, "scroll", false);
  const deltaX = input.direction === "left" ? -input.amount : input.direction === "right" ? input.amount : 0;
  const deltaY = input.direction === "up" ? -input.amount : input.direction === "down" ? input.amount : 0;
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  try {
    reportPhase?.("debugger-attach");
    attached = await attachGuardedDebugger(target);
    throwIfAborted(signal, "scroll", false);
    if (input.ref?.startsWith("ax-")) {
      reportPhase?.("scroll-ax");
      point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, false);
    }
    // The user may have switched tabs or navigated while geometry/debugger
    // preparation was in progress. Recheck immediately before native input.
    await requireOwnedMetadata(chromeTabId);
    requireScrollReady(await chrome.tabs.get(chromeTabId));
    await assertCloudDisplayedFrame(input,chromeTabId);
    throwIfAborted(signal, "scroll", false);
    reportPhase?.("cdp-wheel");
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    // Issue exactly one wheel event. Cancellation bounds the wait, not the
    // browser's effect; a missing acknowledgement is never success.
    const pending = sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseWheel", x: point.x, y: point.y, deltaX, deltaY,
    });
    await waitPersonalInputAcknowledgement(pending, signal, "scroll", value => { interrupted = value; });
    return { tabId: input.tabId, completed: true };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    reportPhase?.("debugger-detach");
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted);
    else await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

// Observe editable content in the isolated world without returning its text.
// A completed CDP dispatch is not proof that a rich editor changed.
function observePersonalEditableMutation(stage, ref, expectedText, mode = "replace", point) {
  const prior = globalThis.__mcpV3EditorMutation;
  if (stage === "cleanup") {
    prior?.observer?.disconnect();
    delete globalThis.__mcpV3EditorMutation;
    return { ready: false };
  }
  // Verify the actual focused element even when an explicit ref was supplied.
  // The focused control of a FRAMESET lives in the active child document.
  if (document.hasFocus?.() === false) return { ready: false };
  let active = document.activeElement;
  for (let depth = 0; depth < 4 && active?.shadowRoot?.activeElement; depth += 1) {
    active = active.shadowRoot.activeElement;
  }
  const element = ref ? globalThis.__mcpV3OwnedRefElements?.get(ref) : active;
  if (!element || element !== active && !element.contains?.(active)) return { ready: false };
  if (point) {
    let hit = document.elementFromPoint(point.x, point.y);
    for (let depth = 0; depth < 6; depth += 1) {
      const inner = hit?.shadowRoot?.elementFromPoint?.(point.x, point.y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit || hit !== active && !active.contains?.(hit)) return { ready: false };
  }
  const tag = String(element?.tagName || "").toLowerCase();
  const type = String(element?.getAttribute?.("type") || "text").toLowerCase();
  const role = element?.getAttribute?.("role");
  const editable = element?.isConnected &&
    !element.disabled && !element.readOnly && element.getAttribute?.("aria-readonly") !== "true" &&
    (element.isContentEditable || element.editContext != null || role === "textbox" ||
     tag === "textarea" ||
     tag === "input" && !["hidden", "file", "button", "submit", "reset", "image", "radio", "checkbox", "range"].includes(type));
  if (!editable) return { ready: false };
  // EditContext-based Monaco focuses a zero-width div without value or
  // contenteditable. Observe the nearest real editor instead of that div.
  const host = element.closest?.(".monaco-editor, .cm-editor, [contenteditable='true']") ||
    (element.editContext != null ? element.parentElement : null) || element;
  const plain = tag === "input" || tag === "textarea";
  const contextText = element.editContext?.text;
  const virtualEditor = !!element.closest?.(".monaco-editor, .cm-editor");
  // Hidden textareas and rendered virtual lines are not the full editor model.
  const exact = typeof contextText === "string" || !virtualEditor &&
    (typeof element.value === "string" || element.isContentEditable);
  const value = typeof contextText === "string" ? contextText :
    typeof element.value === "string" ? element.value :
    String(element.innerText ?? (host === element ? element : host).textContent ?? "");
  if (stage === "before") {
    prior?.observer?.disconnect();
    const record = { element, host, value, mutated: false };
    if (mode === "insert" && exact && typeof expectedText === "string") {
      let start = element.editContext?.selectionStart ?? element.selectionStart;
      let end = element.editContext?.selectionEnd ?? element.selectionEnd;
      // For rich or virtual DOMs there is no reliable mapping from visual
      // selection offsets to the complete value. Certify only a single
      // text-node contenteditable, native field, or exposed EditContext.
      if (element.isContentEditable && !virtualEditor && element.childNodes?.length === 1 &&
          element.firstChild?.nodeType === 3 && element.firstChild.textContent === value) {
        const selection = element.ownerDocument?.getSelection?.();
        if (selection?.anchorNode === element.firstChild && selection.focusNode === element.firstChild) {
          start = Math.min(selection.anchorOffset, selection.focusOffset);
          end = Math.max(selection.anchorOffset, selection.focusOffset);
        }
      }
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= value.length) {
        record.expectedValue = value.slice(0, start) + expectedText + value.slice(end);
      }
    }
    if (!plain && typeof MutationObserver !== "undefined") {
      try {
        record.observer = new MutationObserver(() => { record.mutated = true; });
        record.observer.observe(host, { subtree: true, childList: true, characterData: true });
      } catch { record.observer?.disconnect(); }
    }
    globalThis.__mcpV3EditorMutation = record;
    return { ready: true, alreadyEqual: exact && value === expectedText,
      ...((element.onkeyup || element.onkeydown || element.onkeypress ||
        element.hasAttribute?.("onkeyup") || element.hasAttribute?.("onkeydown") ||
        element.hasAttribute?.("onkeypress")) ? { keyHandlers: true } : {}),
      ...(element.isContentEditable && host.querySelector?.('[contenteditable="false"]')
        ? { protectedTokens: true } : {}) };
  }
  if (!prior || prior.element !== element) return { ready: false };
  const changed = value !== prior.value || prior.mutated;
  const matches = exact && (mode === "insert"
    ? typeof prior.expectedValue === "string" && value === prior.expectedValue
    : value === expectedText);
  // A mutation is not proof of the intended text. Keep the original
  // observation until it matches or the bounded caller cleans it up.
  if (matches) {
    prior.observer?.disconnect();
    delete globalThis.__mcpV3EditorMutation;
  }
  return { ready: true, changed, matches, plain };
}

async function fill(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  if (!input.guard || input.guard.ref !== input.ref) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Chrome field input requires a bound element guard.");
  }
  if (!input.ref.startsWith("ax-")) {
    const [injection] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId },
      func: probeGuardedElement,
      args: [input.ref, input.guard, true],
    });
    if (injection?.result?.error === "viewport_not_ready") throw coded("STATE_NOT_REACHED", "Chrome field viewport is not ready. For an MCP-owned tab, use browser_viewport preset=window to recover its surface. No input was dispatched.");
    if (!injection?.result || injection.result.error) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Field preflight: " + (["stale_page", "stale_ref", "target_changed", "not_editable", "not_visible", "point_outside_target", "obscured"].includes(injection?.result?.error) ? injection.result.error : "unavailable") + ". No input was dispatched.");
    }
  }
  throwIfAborted(signal, "fill", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  const sendInput = (method, params) => {
    if (signal?.aborted) throwIfAborted(signal, "fill", true);
    return waitPersonalInputAcknowledgement(
      sendScopedPersonalCommand(target, method, params), signal, "fill",
      value => { interrupted = value; });
  };
  try {
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    const ax = input.ref.startsWith("ax-");
    const observedRef = ax ? null : input.ref;
    let point, editablePoint;
    if (!ax) {
      // Revalidate and focus after attaching the debugger: its infobar can
      // change the viewport or the currently focused editor.
      const [revalidated] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: probeGuardedElement,
        args: [input.ref, input.guard, true],
      });
      if (!revalidated?.result || revalidated.result.error) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Editable target changed after Chrome debugger attachment.");
      }
      editablePoint = revalidated.result;
    } else {
      point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, true);
      const [tokens] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId },
        func: (x, y) => {
          const top = document.elementFromPoint(x, y);
          const host = top?.closest?.('[contenteditable="true"]');
          return !!host?.querySelector?.('[contenteditable="false"]');
        },
        args: [point.x, point.y],
      });
      if (tokens?.result === true) {
        throw coded("ACTION_BLOCKED_BY_POLICY",
          "This rich editor contains protected tokens. Click the insertion point and use browser_type.");
      }
      await sendInput("Input.dispatchMouseEvent", {
        type: "mouseMoved", x: point.x, y: point.y, button: "none",
      });
      const hovered = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, true);
      if (hovered.x !== point.x || hovered.y !== point.y) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The editable accessibility target moved after hover. No input was dispatched.");
      }
      for (const type of ["mousePressed", "mouseReleased"]) {
        await sendInput("Input.dispatchMouseEvent", {
          type, x: point.x, y: point.y, button: "left", clickCount: 1,
        });
      }
      point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, true);
    }
    let [before] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: observePersonalEditableMutation,
      args: ["before", observedRef, input.value, "replace", point ?? null],
    });
    // Some editors require a trusted pointer event to acquire focus. Do not
    // dispatch replacement keys until the original guarded ref is focused.
    if (!ax && before?.result?.ready !== true) {
      throwIfAborted(signal, "fill", false);
      await sendInput("Input.dispatchMouseEvent", {
        type: "mouseMoved", x: editablePoint.x, y: editablePoint.y, button: "none",
      });
      const [hovered] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: probeGuardedElement,
        args: [input.ref, input.guard, true, editablePoint.x, editablePoint.y, true],
      });
      if (!hovered?.result || hovered.result.error ||
          hovered.result.x !== editablePoint.x || hovered.result.y !== editablePoint.y) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The editable target changed after hover. No input was dispatched.");
      }
      throwIfAborted(signal, "fill", false);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await sendInput("Input.dispatchMouseEvent", {
          type, x: editablePoint.x, y: editablePoint.y, button: "left", clickCount: 1,
        });
      }
      [before] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: observePersonalEditableMutation,
        args: ["before", observedRef, input.value, "replace", null],
      });
    }
    if (before?.result?.ready !== true) throw coded("STATE_NOT_REACHED", "The requested field does not have verified editable focus.");
    if (before.result.protectedTokens === true) {
      throw coded("ACTION_BLOCKED_BY_POLICY",
        "This rich editor contains protected tokens. Click the insertion point and use browser_type; browser_fill could delete the tokens.");
    }
    const keyEvents = before.result.keyHandlers === true;
    throwIfAborted(signal, "fill", false);
    // Select the focused field's existing content using trusted keyboard input.
    for (const event of [
      { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 },
      { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 },
      { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
      { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
    ]) await sendInput("Input.dispatchKeyEvent", event);
    if (keyEvents) await insertPersonalTextWithKeys(target, input.value, signal, sendInput);
    else await sendInput("Input.insertText", { text: input.value });
    let verified = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const [after] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: observePersonalEditableMutation,
        args: ["after", observedRef, input.value],
      }).catch(() => []);
      verified = after?.documentId === before.documentId &&
        after?.result?.ready === true && after.result.matches === true;
      if (verified) break;
      if (attempt < 3) await delay(100, signal);
    }
    return { tabId: input.tabId, completed: true, ...(!verified ? { unverified: true } : {}) };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    const cleanup = () => executeOwnedPersonalScript({ target: { tabId: chromeTabId },
      func: observePersonalEditableMutation, args: ["cleanup", null, null] }).catch(() => undefined);
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted, cleanup);
    else {
      await cleanup();
      await detachGuardedDebugger(target, attached).catch(() => undefined);
    }
  }
}

function inspectGuardedForm(ref) {
  const element = globalThis.__mcpV3OwnedRefElements?.get(ref);
  if (!element?.isConnected || element.disabled) return { error: "missing_or_disabled" };
  const tag = element.tagName.toLowerCase();
  const type = String(element.getAttribute("type") || "text").toLowerCase();
  if (tag === "select") {
    return { kind: "select", multiple: element.multiple === true, options:
      Array.from(element.options || []).slice(0, 1000).map((option, index) => ({
        index, label: String(option.textContent || "").replace(/\\s+/gu, " ").trim().slice(0, 500),
        value: String(option.value || "").slice(0, 500),
        selected: option.selected === true, disabled: option.disabled === true,
      })),
    };
  }
  if (tag === "input" && ["checkbox", "radio"].includes(type)) {
    return { kind: type, checked: element.checked === true };
  }
  if (tag === "input" && type === "range") {
    return { kind: "range", min: Number(element.min || 0), max: Number(element.max || 100),
      step: Number(element.step || 1), value: Number(element.value) };
  }
  if (tag === "textarea" || tag === "input" && !["file", "hidden", "button", "submit", "reset", "image"].includes(type) ||
      element.isContentEditable) {
    return { kind: "text" };
  }
  return { error: "unsupported_control" };
}

async function formInput(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  if (!input.guard || input.guard.ref !== input.ref) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Form control requires a bound reference.");
  }
  const value = input.value;
  const ax = input.ref.startsWith("ax-");
  let inspected;
  let point;
  if (!ax) {
    const [observed] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: probeGuardedElement,
      args: [input.ref, input.guard, false],
    });
    point = observed?.result;
    if (!point || point.error) throw coded("BROWSER_CONFIRMATION_INVALID", "Form control is stale or obscured.");
    const [detail] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: inspectGuardedForm, args: [input.ref],
    });
    inspected = detail?.result;
    if (!inspected || inspected.error) throw coded("BROWSER_CONFIRMATION_INVALID", "Unsupported or stale form control.");
  }
  throwIfAborted(signal, "formInput", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  try {
    attached = await attachGuardedDebugger(target);
    if (ax) {
      point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, false);
      const kind = input.guard.role;
      inspected = { kind: kind === "checkbox" || kind === "radio" ? kind :
        kind === "textbox" || kind === "searchbox" || kind === "spinbutton" ? "text" : "unsupported" };
      if (kind === "checkbox" || kind === "radio") {
        const record = axTargetsByTab.get(chromeTabId)?.targets.get(input.ref);
        const state = await sendScopedPersonalCommand(target, "Accessibility.getPartialAXTree", {
          backendNodeId: record.backendDOMNodeId, fetchRelatives: false,
        });
        const checked = state?.nodes?.[0]?.properties?.find((property) => property.name === "checked")?.value?.value;
        inspected.checked = checked === "true" || checked === true;
      }
    }
    if (Array.isArray(value) && (!inspected.multiple || inspected.kind !== "select")) {
      if (value.length !== 1 || inspected.kind !== "select") {
        throw coded("INVALID_ARGUMENT", "Multiple options require a native multi-select control.");
      }
    }
    const dispatchKey = async (key, code, keyCode, modifiers = 0) => {
      for (const kind of ["keyDown", "keyUp"]) {
        await sendScopedPersonalCommand(target, "Input.dispatchKeyEvent", {
          type: kind, key, code, windowsVirtualKeyCode: keyCode, modifiers,
        });
      }
    };
    const clickPoint = async () => {
      for (const kind of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
          type: kind, x: point.x, y: point.y, button: kind === "mouseMoved" ? "none" : "left",
          clickCount: 1,
        });
      }
    };
    if (typeof value === "boolean") {
      if (!["checkbox", "radio"].includes(inspected.kind) || inspected.kind === "radio" && !value) {
        throw coded("INVALID_ARGUMENT", "Boolean value requires a checkbox or a checked radio.");
      }
      if (inspected.checked !== value) await clickPoint();
    } else if (inspected.kind === "select") {
      const desired = (Array.isArray(value) ? value : [String(value)]);
      const options = inspected.options || [];
      const chosen = desired.map((item) => options.findIndex((o) => !o.disabled &&
        (o.value === item || o.label === item)));
      if (chosen.some((index) => index < 0)) throw coded("INVALID_ARGUMENT", "Requested select option does not exist.");
      if (inspected.multiple) {
        // Native listboxes: move with Control+Home/Down and toggle using Control+Space.
        await clickPoint();
        const current = new Set(options.filter((o) => o.selected).map((o) => o.index));
        const wanted = new Set(chosen);
        const changes = options.filter((o) => current.has(o.index) !== wanted.has(o.index));
        if (options.length > 100 || changes.length > 50) throw coded("LIMIT_EXCEEDED", "Multi-select keyboard action budget exceeded.");
        await dispatchKey("Home", "Home", 36, 2);
        let position = 0;
        for (const option of changes) {
          while (position < option.index) {
            await dispatchKey("ArrowDown", "ArrowDown", 40, 2);
            position += 1;
          }
          await dispatchKey(" ", "Space", 32, 2);
        }
      } else {
        if (desired.length !== 1) throw coded("INVALID_ARGUMENT", "Single-select accepts one option.");
        await clickPoint();
        await dispatchKey("Home", "Home", 36);
        for (let index = 0; index < chosen[0]; index += 1) {
          throwIfAborted(signal, "formInput", true);
          await dispatchKey("ArrowDown", "ArrowDown", 40);
        }
        await dispatchKey("Enter", "Enter", 13);
      }
    } else if (inspected.kind === "text" && !Array.isArray(value)) {
      await clickPoint();
      await dispatchKey("a", "KeyA", 65, 2);
      await dispatchKey("Backspace", "Backspace", 8);
      await sendScopedPersonalCommand(target, "Input.insertText", { text: String(value) });
    } else if (inspected.kind === "range" && typeof value === "number") {
      const { min, max, step } = inspected;
      if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || step <= 0 ||
          value < min || value > max || Math.abs((value - min) / step - Math.round((value - min) / step)) > 1e-6) {
        throw coded("INVALID_ARGUMENT", "Slider value must match its legal range and step.");
      }
      const ticks = Math.round((value - min) / step);
      if (ticks > 1000) throw coded("LIMIT_EXCEEDED", "Slider requires too many keyboard inputs.");
      await clickPoint();
      await dispatchKey("Home", "Home", 36);
      for (let i = 0; i < ticks; i += 1) {
        throwIfAborted(signal, "formInput", true);
        await dispatchKey("ArrowRight", "ArrowRight", 39);
      }
    } else {
      throw coded("INVALID_ARGUMENT", "Value does not match the observed control type.");
    }
    return { tabId: input.tabId, completed: true };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome form control input is unavailable.");
  } finally {
    await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

// CDP physical keyboard events are needed by autocomplete, masks and rich editors.
// US-ASCII characters map to their US key. Other characters still arrive as one
// trusted keystroke carrying their own key value, as on a native layout: accented
// Latin letters keep their base letter's physical code, other scripts report no
// physical key. Control characters other than newline have no keystroke.
function physicalTypingKey(character) {
  const codePoint = character.codePointAt(0);
  if (codePoint >= 65 && codePoint <= 90) return {
    key: character, code: "Key" + character, keyCode: codePoint, modifiers: 8,
  };
  if (codePoint >= 97 && codePoint <= 122) return {
    key: character, code: "Key" + character.toUpperCase(), keyCode: codePoint - 32, modifiers: 0,
  };
  if (codePoint >= 48 && codePoint <= 57) return {
    key: character, code: "Digit" + character, keyCode: codePoint, modifiers: 0,
  };
  if (character === " ") return { key: " ", code: "Space", keyCode: 32, modifiers: 0 };
  if (codePoint === 10) return { key: "Enter", code: "Enter", keyCode: 13, modifiers: 0 };
  const symbols = {
    "-": ["Minus", 189, 0], "_": ["Minus", 189, 8],
    "=": ["Equal", 187, 0], "+": ["Equal", 187, 8],
    ".": ["Period", 190, 0], ">": ["Period", 190, 8],
    ",": ["Comma", 188, 0], "<": ["Comma", 188, 8],
    "/": ["Slash", 191, 0], "?": ["Slash", 191, 8],
    ";": ["Semicolon", 186, 0], ":": ["Semicolon", 186, 8],
    "'": ["Quote", 222, 0], '"': ["Quote", 222, 8],
    "[": ["BracketLeft", 219, 0], "{": ["BracketLeft", 219, 8],
    "]": ["BracketRight", 221, 0], "}": ["BracketRight", 221, 8],
    "|": ["Backslash", 220, 8],
    "!": ["Digit1", 49, 8], "@": ["Digit2", 50, 8],
    "#": ["Digit3", 51, 8], "$": ["Digit4", 52, 8],
    "%": ["Digit5", 53, 8], "^": ["Digit6", 54, 8],
    "&": ["Digit7", 55, 8], "*": ["Digit8", 56, 8],
    "(": ["Digit9", 57, 8], ")": ["Digit0", 48, 8],
  };
  const mapping = symbols[character];
  if (mapping) return { key: character, code: mapping[0], keyCode: mapping[1], modifiers: mapping[2] };
  if (codePoint < 32 || (codePoint >= 127 && codePoint < 160)) return null;
  const base = character.normalize("NFD").charAt(0);
  const latin = base !== character && /^[A-Za-z]$/u.test(base) ? physicalTypingKey(base) : null;
  return latin ? { key: character, code: latin.code, keyCode: latin.keyCode, modifiers: latin.modifiers } :
    { key: character, code: "", keyCode: 0, modifiers: 0 };
}

// Han, kana and Hangul are typed through an input method on every desktop OS, so
// slow typing commits them as one IME composition per run, as editors expect.
function imeComposedCharacter(character) {
  return /[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Bopomofo}]/u.test(character);
}

// Use native keyboard events for legacy controls whose filters depend on keyup.
async function insertPersonalTextWithKeys(target, text, signal, sendInput = (method, params) => sendScopedPersonalCommand(target, method, params)) {
  if (Array.from(text).length > 2000 || /[\\r\\n]/u.test(text)) {
    throw coded("LIMIT_EXCEEDED", "Legacy key-event input must be at most 2,000 characters without Enter.");
  }
  for (const character of text) {
    throwIfAborted(signal, "fill", true);
    const key = physicalTypingKey(character);
    if (!key) {
      await sendInput("Input.insertText", { text: character });
      continue;
    }
    const args = { key: key.key, code: key.code,
      windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode,
      modifiers: key.modifiers };
    await sendInput("Input.dispatchKeyEvent", {
      ...args, type: "keyDown", text: character, unmodifiedText: character,
    });
    await sendInput("Input.dispatchKeyEvent", { ...args, type: "keyUp" });
  }
}

function personalFocusedFieldNeedsKeys(expectedUrl) {
  if (location.href !== expectedUrl) return false;
  const element = document.activeElement;
  return Boolean(element && (element.onkeyup || element.onkeydown || element.onkeypress ||
    element.hasAttribute?.("onkeyup") || element.hasAttribute?.("onkeydown") ||
    element.hasAttribute?.("onkeypress")));
}

async function typeText(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!input.guard || tab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Chrome type input requires a bound page guard.");
  }
  if (input.slowly && Array.from(input.text).length > 2000) {
    throw coded("LIMIT_EXCEEDED", "Slow typing is limited to 2,000 characters.");
  }
  throwIfAborted(signal, "type", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  const sendInput = (method, params) => {
    if (signal?.aborted) throwIfAborted(signal, "type", true);
    return waitPersonalInputAcknowledgement(
      sendScopedPersonalCommand(target, method, params), signal, "type",
      value => { interrupted = value; });
  };
  let composing;
  let focused;
  try {
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    const verifyTypedChange = input.text.length > 0 && !input.submit && !/[\\r\\n\\t]/u.test(input.text);
    if (verifyTypedChange) {
      focused = (await executeOwnedPersonalScript({
        target: { tabId: chromeTabId, allFrames: true }, func: observePersonalEditableMutation,
        args: ["before", null, input.text, "insert"],
      })).filter((entry) => entry.result?.ready === true);
      if (focused.length !== 1) {
        throw coded("STATE_NOT_REACHED", "No unique editable field is focused. Click the editor before typing.");
      }
    }
    await assertCloudDisplayedFrame(input,chromeTabId);
    throwIfAborted(signal,"type",false);
    if (input.slowly || focused?.[0]?.result?.keyHandlers === true) {
      const processKey = { key: "Process", code: "", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
      const chars = Array.from(input.text);
      for (let index = 0; index < chars.length; index += 1) {
        throwIfAborted(signal, "type", true);
        await assertCloudDisplayedFrame(input,chromeTabId);
        throwIfAborted(signal,"type",true);
        const char = chars[index];
        if (imeComposedCharacter(char)) {
          composing = "";
          while (index < chars.length && imeComposedCharacter(chars[index])) {
            throwIfAborted(signal, "type", true);
            composing += chars[index];
            await sendInput("Input.dispatchKeyEvent", { ...processKey, type: "rawKeyDown" });
            await sendInput("Input.imeSetComposition", {
              text: composing, selectionStart: composing.length, selectionEnd: composing.length,
            });
            await sendInput("Input.dispatchKeyEvent", { ...processKey, type: "keyUp" });
            await new Promise((resolve) => setTimeout(resolve, 15));
            index += 1;
          }
          index -= 1;
          const committed = composing;
          composing = undefined;
          await sendInput("Input.insertText", { text: committed });
          continue;
        }
        const physical = physicalTypingKey(char);
        if (physical) {
          const args = { key: physical.key, code: physical.code,
            windowsVirtualKeyCode: physical.keyCode, nativeVirtualKeyCode: physical.keyCode,
            modifiers: physical.modifiers };
          await sendInput("Input.dispatchKeyEvent", {
            ...args, type: "keyDown", text: char, unmodifiedText: char,
          });
          await sendInput("Input.dispatchKeyEvent", {
            ...args, type: "keyUp",
          });
        } else {
          await sendInput("Input.insertText", { text: char });
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } else {
      await sendInput("Input.insertText", { text: input.text });
    }
    // Multiline, submission, or other paths without an exact read-back are
    // dispatched, not verified.
    let unverified = input.text.length > 0 && !verifyTypedChange;
    if (verifyTypedChange) {
      let verified = false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const observed = await executeOwnedPersonalScript({
          target: { tabId: chromeTabId, frameIds: [focused[0].frameId] },
          func: observePersonalEditableMutation, args: ["after", null, input.text, "insert"],
        }).catch(() => []);
        verified = observed[0]?.documentId === focused[0].documentId &&
          observed[0]?.result?.ready === true && observed[0].result.matches === true;
        if (verified) break;
        if (attempt < 3) await delay(100, signal);
      }
      unverified = !verified;
    }
    if (input.submit) {
      for (const kind of ["keyDown", "keyUp"]) {
        await sendInput("Input.dispatchKeyEvent", {
          type: kind, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
        });
      }
    }
    return { tabId: input.tabId, completed: true, ...(unverified ? { unverified: true } : {}) };
  } catch (error) {
    if (composing !== undefined && !interrupted) {
      // Cancel an acknowledged composition, but never send compensating input
      // while a previous native command has an unresolved outcome.
      const reset = sendScopedPersonalCommand(target, "Input.imeSetComposition", {
        text: "", selectionStart: 0, selectionEnd: 0,
      });
      await waitPersonalInputAcknowledgement(reset, undefined, "type",
        value => { interrupted = value; }).catch(() => undefined);
    }
    if (interrupted) throw coded("EXECUTION_OUTCOME_UNKNOWN", "CDP type acknowledgement unavailable; inspect before another mutation.");
    if (signal?.aborted) throw cancellationError("type", signal, true);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    const cleanup = async () => {
      for (const entry of focused ?? []) {
        await executeOwnedPersonalScript({
          target: { tabId: chromeTabId, frameIds: [entry.frameId] },
          func: observePersonalEditableMutation, args: ["cleanup", null, null],
        }).catch(() => undefined);
      }
    };
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted, cleanup);
    else {
      await cleanup();
      await detachGuardedDebugger(target, attached).catch(() => undefined);
    }
  }
}

async function press(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!input.guard || tab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Chrome keyboard input requires the original page URL.");
  }
  const keys = String(input.key).trim().split(/\\s+/u).map(parseChromeKey);
  const repeat = input.repeat ?? 1;
  if (keys.length * repeat > 100) throw coded("LIMIT_EXCEEDED", "Chrome key sequence exceeds 100 inputs.");
  if (repeat > 1 && keys.some((key) => key.key === "Enter")) throw coded("ACTION_BLOCKED_BY_POLICY", "Repeating Enter can submit multiple forms.");
  throwIfAborted(signal, "press", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  try {
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    for (let n = 0; n < repeat; n += 1) {
      for (const key of keys) {
        await assertCloudDisplayedFrame(input,chromeTabId);
        throwIfAborted(signal, "press", true);
        const down = sendScopedPersonalCommand(target, "Input.dispatchKeyEvent", {
          type: "keyDown", key: key.key, code: key.code,
          windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode,
          modifiers: key.modifiers, ...(key.text ? { text: key.text } : {}),
        });
        await waitPersonalInputAcknowledgement(down, signal, "press", value => { interrupted = value; });
        const up = sendScopedPersonalCommand(target, "Input.dispatchKeyEvent", {
          type: "keyUp", key: key.key, code: key.code,
          windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode,
          modifiers: key.modifiers,
        });
        await waitPersonalInputAcknowledgement(up, signal, "press", value => { interrupted = value; });
      }
    }
    return { tabId: input.tabId, completed: true };
  } catch (error) {
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable or occupied by DevTools.");
  } finally {
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted);
    else await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

// Only observe state here: abandoning a stalled read cannot redispatch input.
async function readPersonalWaitState(chromeTabId, input, observeMs, timeoutMs, signal) {
  if (timeoutMs <= 0 || signal?.aborted) return null;
  let timer, onAbort;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    onAbort = () => resolve(null);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const observation = Promise.resolve().then(async () => {
      if (input.url && !input.text && !input.ref && !input.absentText) {
        // tabs.get reads the committed URL, independently of renderer
        // destruction or loading. A pending navigation is not evidence.
        const tab = await chrome.tabs.get(chromeTabId);
        if (typeof tab?.url !== "string" || (tab.pendingUrl && tab.pendingUrl !== tab.url)) return null;
        return tab.url === input.url;
      }
      const [result] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId }, func: waitProbe,
        args: [input.text ?? null, input.ref ?? null, input.url ?? null, input.absentText ?? null, observeMs],
      });
      return result?.result ?? null;
    }).catch(() => null);
    return await Promise.race([observation, expired]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function wait(input, signal) {
  if (typeof input.forUser === "string") return waitForUser(input, signal);
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(1, Math.min(120000, input.timeoutMs)) : 30000;
  if (!input.text && !input.ref && !input.absentText && !input.url) {
    await delay(timeoutMs, signal);
    return { tabId: input.tabId, completed: true };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal, "wait", false);
    const slice = Math.min(250, deadline - Date.now());
    if (slice <= 0) break;
    const started = Date.now();
    const result = await readPersonalWaitState(chromeTabId, input, slice, deadline - Date.now(), signal);
    throwIfAborted(signal, "wait", false);
    if (result === true) return { tabId: input.tabId, completed: true };
    // Navigation can destroy the script context; avoid a busy loop.
    if (Date.now() - started < slice) await delay(Math.min(50, Math.max(0, deadline - Date.now())), signal);
  }
  throw coded("STATE_NOT_REACHED", "The requested personal browser state was not reached before timeout.");
}

async function extract(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const metadata = await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "extract", false);
  if (metadata?.localHtmlGrant && input.completion === "document-and-safe-pagination") {
    throw coded("ACTION_BLOCKED_BY_POLICY", "Local HTML cannot navigate to another document through pagination.");
  }
  if (input.completion === "document-and-safe-pagination") {
    return extractWithSafePagination(input, chromeTabId, signal);
  }
  const tab = await chrome.tabs.get(chromeTabId);
  if (metadata?.localHtmlGrant) await assertLocalHtmlGrant(chromeTabId, metadata.localHtmlGrant, tab);
  else assertPersonalNavigationTarget(tab.url);
  const result = await readPersonalExtraction(chromeTabId, input, tab.url, input.completion === "document");
  throwIfAborted(signal, "extract", false);
  return {
    tabId: input.tabId,
    format: input.format ?? "text",
    value: result.value,
    ...(result.completeness ? { completeness: result.completeness } : {}),
  };
}

async function readPersonalExtraction(chromeTabId, input, expectedUrl, complete) {
  let result;
  try {
    [result] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId },
      func: complete ? extractCompletePersonalFrame : extractPage,
      args: [input.ref ?? null, input.selector ?? null, input.format ?? "text", expectedUrl],
    });
  } catch {
    throw coded("FRAME_NOT_READY", "Owned Chrome document is unavailable for extraction.");
  }
  if (!result || result.result?.stale) {
    throw coded("FRAME_NOT_READY", "The owned Chrome document navigated during extraction.");
  }
  if (!result.result?.found) {
    throw coded("LOCATOR_NOT_FOUND", "The requested personal browser extraction target was not found.");
  }
  return result.result;
}

const PERSONAL_PAGINATION_MAX_PAGES = 5;
const PERSONAL_PAGINATION_MAX_BYTES = 480000;
const PERSONAL_PAGINATION_BUDGET_MS = 50000;

// Follows only semantic rel=next links inside this owned tab, never arbitrary
// "Next" controls: same origin, public http(s), bounded pages, bytes and time,
// and it stops on cycles, redirects away from the origin or missing targets.
async function extractWithSafePagination(input, chromeTabId, signal) {
  const format = input.format ?? "text";
  const deadline = Date.now() + PERSONAL_PAGINATION_BUDGET_MS;
  const values = [];
  const visited = new Set();
  const signatures = new Set();
  let origin;
  let scrolls = 0;
  const finish = (status, reason, paginationAvailable) => {
    const combined = values.length > 1 ? values.join(String.fromCharCode(10, 10)) : values[0] ?? "";
    const value = typeof combined === "string"
      ? boundPersonalText(combined, PERSONAL_PAGINATION_MAX_BYTES) : combined;
    const truncated = value !== combined;
    const bytes = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;
    return {
      tabId: input.tabId, format, value,
      completeness: {
        status: truncated ? "partial" : status, reason: truncated ? "byte-limit" : reason,
        mode: "document-and-safe-pagination", pages: Math.max(1, values.length), scrolls, bytes,
        ...(paginationAvailable ? { paginationAvailable: true } : {}),
      },
    };
  };
  while (true) {
    throwIfAborted(signal, "extract", false);
    const metadata = await requireOwnedMetadata(chromeTabId);
    const tab = await chrome.tabs.get(chromeTabId);
    let pageUrl;
    try {
      pageUrl = new URL(assertPersonalNavigationTarget(tab.url));
    } catch (error) {
      if (values.length === 0) throw error;
      return finish("partial", "unsafe-pagination", false);
    }
    // A redirect away from the first page's origin ends pagination unread.
    origin ??= pageUrl.origin;
    if (pageUrl.origin !== origin) return finish("partial", "unsafe-pagination", false);
    let page;
    try {
      page = await readPersonalExtraction(chromeTabId, input, tab.url, true);
    } catch (error) {
      if (values.length === 0 || !error?.code) throw error;
      return finish("partial", "no-progress", false);
    }
    const text = typeof page.value === "string" ? page.value : JSON.stringify(page.value);
    const signature = personalTextSignature(text);
    if (signatures.has(signature)) return finish("partial", "cycle", true);
    signatures.add(signature);
    visited.add(withoutPersonalHash(pageUrl));
    values.push(page.value);
    scrolls += Number.isInteger(page.completeness?.scrolls) ? page.completeness.scrolls : 0;
    const nextUrl = await probePersonalNextPage(chromeTabId, tab.url);
    if (page.completeness?.status !== "complete") {
      return finish("partial", page.completeness?.reason ?? "no-progress", Boolean(nextUrl));
    }
    if (!nextUrl) return finish("complete", "pagination-end", false);
    if (format !== "text" || typeof input.ref === "string" || metadata.sticky) {
      return finish("partial", "unsafe-pagination", true);
    }
    if (values.length >= PERSONAL_PAGINATION_MAX_PAGES) return finish("partial", "page-limit", true);
    let target;
    try {
      target = new URL(assertPersonalNavigationTarget(nextUrl));
    } catch {
      return finish("partial", "unsafe-pagination", true);
    }
    if (target.origin !== pageUrl.origin) return finish("partial", "unsafe-pagination", true);
    if (visited.has(withoutPersonalHash(target))) return finish("partial", "cycle", true);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return finish("partial", "time-limit", true);
    axTargetsByTab.delete(chromeTabId);
    await preservePersonalConsole(chromeTabId, signal);
    const loaded = await loadPersonalTabUrl(chromeTabId, target.href, Math.min(30000, remaining), signal);
    metadata.lastUsedAt = new Date().toISOString();
    metadata.requestedUrl = target.href;
    await updateMetadata(chromeTabId, metadata);
    if (!loaded) return finish("partial", "time-limit", true);
  }
}

function withoutPersonalHash(url) {
  const copy = new URL(url.href);
  copy.hash = "";
  return copy.href;
}

function personalTextSignature(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16) + ":" + text.length;
}

function boundPersonalText(value, maxBytes) {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) return value;
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && encoder.encode(value.slice(0, end)).byteLength > maxBytes) end = Math.floor(end * 0.9);
  return value.slice(0, end);
}

async function probePersonalNextPage(chromeTabId, expectedUrl) {
  const [result] = await executeOwnedPersonalScript({
    target: { tabId: chromeTabId },
    func: readPersonalNextPageLink,
    args: [expectedUrl],
  }).catch(() => []);
  return typeof result?.result === "string" ? result.result : null;
}

// Runs in the page: only a semantic rel=next link or anchor counts as pagination.
function readPersonalNextPageLink(expectedUrl) {
  if (location.href !== expectedUrl) return null;
  const link = document.querySelector('link[rel~="next"][href],a[rel~="next"][href]');
  const href = link?.getAttribute("href");
  if (!href) return null;
  try { return new URL(href, location.href).href; } catch { return null; }
}

// Waits for the owned tab to start and finish loading the requested URL; a
// timeout resolves false so already collected pages are still returned.
async function loadPersonalTabUrl(chromeTabId, url, timeoutMs, signal) {
  let cleanup = () => undefined;
  const loaded = new Promise((resolve, reject) => {
    let loading = false;
    const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
    const onAbort = () => { cleanup(); reject(cancellationError("extract", signal, false)); };
    const onUpdated = (tabId, change) => {
      if (tabId !== chromeTabId) return;
      if (change.status === "loading") loading = true;
      else if (change.status === "complete" && loading) { cleanup(); resolve(true); }
    };
    cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
  try {
    await chrome.tabs.update(chromeTabId, { url });
  } catch {
    cleanup();
    throw coded("FRAME_NOT_READY", "Chrome refused to load the next page in the owned tab.");
  }
  return loaded;
}

// Discover only scriptable child frames of this explicitly MCP-owned Chrome tab.
// Names and document titles must match exactly; ambiguous targets fail closed.
// The injected code executes independently inside each accessible frame, including
// cross-origin frames for which Chrome granted host permission.
function describePersonalFrame() {
  return {
    url: location.href, name: window.name || "", title: document.title || "",
    // A cross-origin child cannot access its frameElement. Its parent's public
    // iframe attributes can still resolve a unique named frame by exact src.
    embedded: Array.from(document.querySelectorAll("iframe,frame")).slice(0, 128).map((frame) => ({
      id: frame.id || "", name: frame.getAttribute("name") || "",
      title: frame.getAttribute("title") || "", src: frame.src || "",
    })),
  };
}

// Runs inside the selected frame, not in the service worker. Capture is bounded,
// restores scroll position and never follows links or interacts with another tab.
async function extractCompletePersonalFrame(ref, selector, format, expectedUrl) {
  if (location.href !== expectedUrl) return { found: false, stale: true };
  const element = typeof ref === "string"
    ? globalThis.__mcpV3OwnedRefElements?.get(ref)
    : selector ? document.querySelector(selector) : document.body;
  if (!element || typeof ref === "string" && !element.isConnected) return { found: false };
  const scrollNode = selector || ref ? element : (document.scrollingElement || document.documentElement);
  const originalScroll = scrollNode.scrollTop;
  const deadline = Date.now() + 3500;
  const maxScrolls = 12;
  const maxBytes = 160000;
  let scrolls = 0;
  let reason = "scroll-limit";
  let output = "";
  let previous = "";
  let unchanged = 0;
  let stableEnd = 0;
  try {
    while (true) {
      if (location.href !== expectedUrl) return { found: false, stale: true };
      const current = String(format === "html"
        ? (element.outerHTML || element.innerHTML || "")
        : (element.innerText || element.textContent || ""));
      // Preserve growing page text, while retaining distinct virtualized chunks.
      if (current.length > output.length && current.includes(output)) output = current;
      else if (current !== previous && !output.includes(current)) {
        output += (output ? String.fromCharCode(10) : "") + current;
      }
      previous = current;
      const bytes = new TextEncoder().encode(output).byteLength;
      if (bytes > maxBytes) { reason = "byte-limit"; break; }
      const bottom = scrollNode.scrollTop + scrollNode.clientHeight >= scrollNode.scrollHeight - 2;
      stableEnd = bottom ? stableEnd + 1 : 0;
      unchanged = current === output ? unchanged + 1 : 0;
      if (stableEnd >= 2) { reason = "end-of-document"; break; }
      if (Date.now() >= deadline) { reason = "time-limit"; break; }
      if (scrolls >= maxScrolls) { reason = "scroll-limit"; break; }
      if (unchanged > 6 && !bottom) { reason = "no-progress"; break; }
      scrollNode.scrollTop = Math.min(scrollNode.scrollHeight, scrollNode.scrollTop + Math.max(1, scrollNode.clientHeight * 0.8));
      scrolls += 1;
      await new Promise((resolve) => setTimeout(resolve, 85));
    }
  } finally {
    scrollNode.scrollTop = originalScroll;
  }
  const bounded = new TextEncoder().encode(output).byteLength > maxBytes
    ? output.slice(0, Math.floor(maxBytes / 4)) : output;
  const bytes = new TextEncoder().encode(bounded).byteLength;
  const value = format === "json"
    ? { text: bounded, tag: element.tagName?.toLowerCase?.() || null }
    : bounded;
  return { found: true, value, completeness: {
    status: reason === "end-of-document" ? "complete" : "partial",
    reason, mode: "document", pages: 1, scrolls, bytes,
  } };
}

async function frameExtract(input, signal) {
  if (input.completion === "document-and-safe-pagination") {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED",
      "Cross-page pagination is not safe without an explicit, verified navigation plan.");
  }
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "frameExtract", false);
  if (typeof input.frame !== "string" || input.frame.length === 0 || input.frame.length > 200) {
    throw coded("INVALID_ARGUMENT", "Frame name is required.");
  }
  let frames;
  try {
    frames = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, allFrames: true },
      func: describePersonalFrame,
    });
  } catch {
    throw coded("FRAME_NOT_READY", "Chrome cannot inspect the requested frame with its current permissions.");
  }
  const aliases = new Set((frames || []).flatMap((parent) =>
    (parent.result?.embedded || [])
      .filter((frame) => [frame.id, frame.name, frame.title].includes(input.frame))
      .map((frame) => frame.src)
      .filter((src) => src.startsWith("https://") || src.startsWith("http://"))));
  const matches = (frames || []).filter((entry) =>
    entry.frameId !== 0 && entry.result &&
    ([entry.result.name, entry.result.title, entry.result.url].includes(input.frame) ||
      aliases.has(entry.result.url)));
  if (matches.length === 0) throw coded("FRAME_NOT_FOUND", "No accessible child frame matches the exact frame name.");
  if (matches.length !== 1) throw coded("LOCATOR_AMBIGUOUS", "Multiple child frames match the requested name.");
  const matched = matches[0];
  assertPersonalNavigationTarget(matched.result.url);
  throwIfAborted(signal, "frameExtract", false);
  let extracted;
  try {
    [extracted] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, frameIds: [matched.frameId] },
      func: input.completion === "document" ? extractCompletePersonalFrame : extractPage,
      args: [null, input.selector ?? null, input.format ?? "text", matched.result.url],
    });
  } catch {
    throw coded("FRAME_NOT_READY", "The child frame is no longer accessible.");
  }
  if (!extracted || extracted.frameId !== matched.frameId ||
      (matched.documentId && extracted.documentId !== matched.documentId) ||
      extracted.result?.stale) {
    throw coded("FRAME_NOT_READY", "The child frame navigated during extraction.");
  }
  if (!extracted.result?.found) throw coded("LOCATOR_NOT_FOUND", "The requested frame extraction target does not exist.");
  throwIfAborted(signal, "frameExtract", false);
  return { tabId: input.tabId, frame: input.frame, format: input.format ?? "text", value: extracted.result.value,
    ...(extracted.result.completeness ? { completeness: extracted.result.completeness } : {}),
  };
}

// Match only a scriptable, uniquely identified direct child frame. The CDP
// pointer stays in top-level CSS coordinates; deeper/navigated/redirected frame
// geometry is intentionally rejected instead of producing a misdirected click.
function probeDirectFrameElement(expectedParentUrl, expectedChildUrl, localPoint) {
  if (location.href !== expectedParentUrl) return { stale: true };
  const frames = Array.from(document.querySelectorAll("iframe,frame")).filter(
    (element) => element.src === expectedChildUrl);
  if (frames.length !== 1) return { ambiguous: frames.length > 1, missing: frames.length === 0 };
  const element = frames[0];
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  if (style.transform !== "none" ||
      Math.abs(rect.width - element.offsetWidth) > 2 ||
      Math.abs(rect.height - element.offsetHeight) > 2 ||
      rect.width <= 0 || rect.height <= 0) return { unsupported: true };
  const x = rect.left + element.clientLeft + localPoint.x;
  const y = rect.top + element.clientTop + localPoint.y;
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight ||
      document.elementFromPoint(x, y) !== element) return { obscured: true };
  return { x, y };
}

function probeDirectFrameControl(expectedUrl, selector, text, match, index, filling) {
  if (location.href !== expectedUrl) return { stale: true };
  // Match the requested label before applying the bound, otherwise a large
  // legacy menu fails simply because its first 200 links are unrelated.
  const candidates = document.querySelectorAll(selector ||
    "button,a,summary,input[type=submit],input[type=button],input[type=image],[role=button],[onclick]");
  const matched = [];
  for (const node of candidates) {
    if (text != null) {
      const type = (node.getAttribute("type") || "").toLowerCase();
      const label = (node.getAttribute("aria-label") || node.getAttribute("title") ||
        (node.tagName === "INPUT" && ["submit", "button", "reset", "image"].includes(type)
          ? node.getAttribute("alt") || node.value : node.innerText || node.textContent) || "").replace(/\\s+/gu, " ").trim();
      if (!(match === "contains" ? label.includes(text) : label === text)) continue;
    }
    matched.push(node);
  }
  const visibleMatches = matched.filter((node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  });
  const eligible = visibleMatches.length ? visibleMatches : matched;
  if (eligible.length > 200) return { ambiguous: true };
  if (eligible.length === 0) return { missing: true };
  if (index == null && eligible.length !== 1) return { ambiguous: true };
  if (index != null && (index < 0 || index >= eligible.length)) return { missing: true };
  const element = eligible[index ?? 0];
  const tag = element.tagName.toLowerCase();
  const type = (element.getAttribute("type") || "").toLowerCase();
  if (element.disabled || element.getAttribute("aria-disabled") === "true") return { disabled: true };
  if (filling && !(tag === "textarea" || (tag === "input" &&
       !["file", "hidden", "submit", "button", "radio", "checkbox", "reset"].includes(type)) ||
       element.isContentEditable)) return { notEditable: true };
  if (filling && (element.readOnly || element.getAttribute("aria-readonly") === "true")) return { notEditable: true };
  if (filling && element.isContentEditable && element.querySelector?.('[contenteditable="false"]')) {
    return { protectedTokens: true };
  }
  element.scrollIntoView({ block: "center", inline: "center" });
  const rect = element.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (rect.width <= 0 || rect.height <= 0 || x < 0 || y < 0 ||
      x >= innerWidth || y >= innerHeight) return { invisible: true };
  const hit = document.elementFromPoint(x, y);
  if (hit !== element && !element.contains(hit)) return { obscured: true };
  return { x, y, tag };
}

function confirmDirectFrameFocus(expectedUrl, selector) {
  if (location.href !== expectedUrl) return false;
  const element = document.querySelector(selector);
  if (!element || !(document.activeElement === element ||
      (element.isContentEditable && element.contains(document.activeElement)))) return false;
  if (element.disabled || element.readOnly || element.getAttribute("aria-readonly") === "true" ||
      element.getAttribute("aria-disabled") === "true") return "notEditable";
  if (element.isContentEditable && element.querySelector?.('[contenteditable="false"]')) return "protectedTokens";
  return true;
}

async function directFrameAction(input, signal, filling) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!input.guard || !input.guard.url || tab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Frame action requires an observed parent tab URL.");
  }
  const operation = filling ? "frameFill" : "frameClick";
  throwIfAborted(signal, operation, false);
  let discovery;
  try {
    discovery = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, allFrames: true }, func: describePersonalFrame,
    });
  } catch {
    throw coded("FRAME_NOT_READY", "Frame discovery is unavailable.");
  }
  const aliases = new Set((discovery || []).flatMap((parent) =>
    (parent.result?.embedded || [])
      .filter((element) => [element.id, element.name, element.title].includes(input.frame))
      .map((element) => element.src)));
  const matches = (discovery || []).filter((entry) => entry.frameId !== 0 && entry.result &&
    ([entry.result.url, entry.result.name, entry.result.title].includes(input.frame) ||
      aliases.has(entry.result.url)));
  if (matches.length !== 1) {
    throw coded(matches.length ? "LOCATOR_AMBIGUOUS" : "FRAME_NOT_FOUND",
      "Frame mutation requires one exact scriptable target.");
  }
  const frame = matches[0];
  assertPersonalNavigationTarget(frame.result.url);
  let candidate;
  try {
    [candidate] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, frameIds: [frame.frameId] },
      func: probeDirectFrameControl,
      args: [frame.result.url, input.selector ?? null, input.text ?? null,
        input.match ?? "exact", input.index ?? null, filling],
    });
  } catch {
    throw coded("FRAME_NOT_READY", "The frame control cannot be inspected.");
  }
  if (!candidate || candidate.frameId !== frame.frameId ||
      (frame.documentId && candidate.documentId !== frame.documentId) ||
      candidate.result?.stale) throw coded("FRAME_NOT_READY", "Frame changed while resolving the control.");
  const point = candidate.result;
  if (point?.protectedTokens) {
    throw coded("ACTION_BLOCKED_BY_POLICY", "This rich editor contains protected tokens. Replacement could delete the tokens.");
  }
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw coded(point?.ambiguous ? "LOCATOR_AMBIGUOUS" : "LOCATOR_NOT_FOUND",
      "Frame target is missing, obscured, disabled or not editable.");
  }
  let parent;
  try {
    [parent] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId }, func: probeDirectFrameElement,
      args: [input.guard.url, frame.result.url, point],
    });
  } catch {
    throw coded("FRAME_NOT_READY", "Direct-frame geometry cannot be verified.");
  }
  if (!Number.isFinite(parent?.result?.x) || !Number.isFinite(parent?.result?.y)) {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED",
      "Frame target needs a visible, unique untransformed direct iframe; nested or redirected frames are unsupported.");
  }
  const before = await chrome.tabs.get(chromeTabId);
  if (before.url !== input.guard.url) throw coded("BROWSER_CONFIRMATION_INVALID", "The parent navigated.");
  const target = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  let pressed = false;
  let dispatched = false;
  const sendInput = async (method, params) => {
    throwIfAborted(signal, operation, dispatched);
    if (params.type === "mousePressed" || params.type === "keyDown") pressed = true;
    dispatched = true;
    await waitPersonalInputAcknowledgement(
      sendScopedPersonalCommand(target, method, params), signal, operation,
      value => { interrupted = value; });
    if (params.type === "mouseReleased" || params.type === "keyUp") pressed = false;
  };
  try {
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
    throwIfAborted(signal, operation, false);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await sendInput("Input.dispatchMouseEvent", {
        type, x: parent.result.x, y: parent.result.y,
        button: type === "mouseMoved" ? "none" : "left",
        buttons: type === "mousePressed" ? 1 : 0, clickCount: 1,
      });
    }
    if (filling) {
      const current = await chrome.tabs.get(chromeTabId);
      if (current.url !== input.guard.url) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The frame host navigated before input.");
      }
      const [focused] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId, frameIds: [frame.frameId] },
        func: confirmDirectFrameFocus, args: [frame.result.url, input.selector ?? null],
      });
      if (!focused || focused.frameId !== frame.frameId ||
          (frame.documentId && focused.documentId !== frame.documentId) ||
          !focused.result) throw coded("FRAME_NOT_READY", "The intended field did not receive native focus.");
      if (focused.result === "protectedTokens") {
        throw coded("ACTION_BLOCKED_BY_POLICY", "This rich editor contains protected tokens. Replacement could delete the tokens.");
      }
      if (focused.result !== true) throw coded("LOCATOR_NOT_FOUND", "The intended field is no longer editable.");
      await sendInput("Input.dispatchKeyEvent", {
        type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2,
      });
      await sendInput("Input.dispatchKeyEvent", {
        type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2,
      });
      const [keyEvents] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId, frameIds: [frame.frameId] },
        func: personalFocusedFieldNeedsKeys, args: [frame.result.url],
      });
      if (keyEvents?.result === true) await insertPersonalTextWithKeys(target, input.value, signal, sendInput);
      else await sendInput("Input.insertText", { text: input.value });
    }
    return { tabId: input.tabId, completed: true };
  } catch (error) {
    if (pressed && !interrupted) interrupted = Promise.resolve();
    if (interrupted) throw coded("EXECUTION_OUTCOME_UNKNOWN", "CDP frame input interrupted; inspect before another mutation.");
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Native frame input is unavailable or the debugger is occupied.");
  } finally {
    if (interrupted) await recoverInterruptedPersonalInput(target, attached, held, interrupted, undefined, pressed);
    else await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

async function frameClick(input, signal) {
  return directFrameAction(input, signal, false);
}

async function frameFill(input, signal) {
  return directFrameAction(input, signal, true);
}

// Read-only legacy profiling. Frame ancestry comes from Chrome's own frame IDs,
// not from guessed iframe names or DOM access across origins.
function inspectPersonalLegacyDocument() {
  const count = (selector) => document.querySelectorAll(selector).length;
  const embedded = Array.from(document.querySelectorAll("iframe,frame")).slice(0, 100).map((node) => ({
    id: (node.id || "").slice(0, 200),
    name: (node.getAttribute("name") || "").slice(0, 200),
    src: (node.src || "").slice(0, 2048),
  }));
  return {
    url: location.href, name: (window.name || "").slice(0, 200),
    title: (document.title || "").slice(0, 500),
    readyState: document.readyState,
    childElementCount: document.documentElement?.childElementCount ?? 0,
    embedded,
    signals: {
      layoutTables: count("table:not([role='grid'])"),
      inlineHandlers: count("[onclick],[onchange],[onkeyup],[ondblclick],[onmousedown]"),
      hashLinks: count("a[href^='#']"),
      targetedNavigation: count("[target]:not([target='_self'])"),
      postForms: count("form[method='post' i]"),
    },
  };
}

// Fingerprints are non-security cache signatures, never authentication proofs.
function personalLegacySignature(input) {
  let hash = 2166136261;
  const value = typeof input === "string" ? input : JSON.stringify(input);
  for (let i = 0; i < value.length; i += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

async function inspectPersonalFrameGraph(chromeTabId) {
  if (!chrome.webNavigation?.getAllFrames) {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome webNavigation permission is required for exact frame ancestry.");
  }
  const tab = await chrome.tabs.get(chromeTabId);
  assertPersonalNavigationTarget(tab.url);
  const [navigation, observations] = await Promise.all([
    chrome.webNavigation.getAllFrames({ tabId: chromeTabId }),
    executeOwnedPersonalScript({
      target: { tabId: chromeTabId, allFrames: true },
      func: inspectPersonalLegacyDocument,
    }),
  ]);
  if (!Array.isArray(navigation) || navigation.length === 0 ||
      navigation.length > 101 || !navigation.some((entry) => entry.frameId === 0)) {
    throw coded("FRAME_NOT_READY", "Chrome returned an incomplete or oversized frame graph.");
  }
  const byId = new Map();
  for (const entry of navigation) {
    if (!Number.isInteger(entry.frameId) || !Number.isInteger(entry.parentFrameId) ||
        byId.has(entry.frameId)) throw coded("FRAME_NOT_READY", "Frame IDs are inconsistent.");
    byId.set(entry.frameId, {
      frameId: entry.frameId, parentFrameId: entry.parentFrameId,
      url: entry.url, children: [], status: "inaccessible",
    });
  }
  const observed = new Map();
  for (const item of observations || []) {
    if (observed.has(item.frameId)) throw coded("FRAME_NOT_READY", "Duplicate scriptable frame ID.");
    observed.set(item.frameId, item);
  }
  for (const frame of byId.values()) {
    if (frame.frameId !== 0) {
      const parent = byId.get(frame.parentFrameId);
      if (!parent) throw coded("FRAME_NOT_READY", "Frame ancestry is incomplete.");
      parent.children.push(frame);
    }
    try {
      assertPersonalNavigationTarget(frame.url);
      const injection = observed.get(frame.frameId);
      if (injection?.result?.url === frame.url) {
        frame.data = injection.result;
        frame.documentId = injection.documentId;
        frame.status = frame.data.readyState === "loading" ? "not-ready" : "ready";
      } else {
        frame.status = "inaccessible";
      }
    } catch {
      frame.status = "inaccessible";
    }
  }
  const root = byId.get(0);
  if (root.url !== tab.url || !root.data) {
    throw coded("FRAME_NOT_READY", "The owned parent tab changed during frame inspection.");
  }
  // Resolve a safe child label from the child's window.name or a unique parent
  // element URL; unnamed siblings use their structural index.
  const visited = new Set([0]);
  const visit = (parent, path, depth) => {
    parent.children.sort((a, b) => a.frameId - b.frameId);
    for (const [index, child] of parent.children.entries()) {
      if (visited.has(child.frameId) || depth > 100) {
        throw coded("FRAME_NOT_READY", "Chrome frame graph has a cycle or excessive depth.");
      }
      visited.add(child.frameId);
      const aliases = (parent.data?.embedded || []).filter((node) => node.src === child.url);
      const alias = aliases.length === 1 ? aliases[0] : null;
      child.index = index;
      child.name = child.data?.name || alias?.name || "";
      child.id = alias?.id || "";
      let segment = child.name || child.id || String(index);
      const duplicates = parent.children.filter((candidate) => {
        const matches = (parent.data?.embedded || []).filter((node) => node.src === candidate.url);
        const match = matches.length === 1 ? matches[0] : null;
        return (candidate.data?.name || match?.name || match?.id || String(parent.children.indexOf(candidate))) === segment;
      });
      if (duplicates.length > 1) segment = String(index);
      child.path = [...path, segment];
      child.depth = depth;
      visit(child, child.path, depth + 1);
    }
  };
  root.path = [];
  root.depth = 0;
  visit(root, [], 1);
  if (visited.size !== byId.size) {
    throw coded("FRAME_NOT_READY", "Chrome returned an orphaned or cyclic frame graph.");
  }
  const end = await chrome.tabs.get(chromeTabId);
  if (end.url !== tab.url) throw coded("FRAME_NOT_READY", "The tab navigated during frame inspection.");
  return { root, byId };
}

async function profilePage(input, signal, precomputedGraph) {
  const started = performance.now();
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "profilePage", false);
  const graph = precomputedGraph || await inspectPersonalFrameGraph(chromeTabId);
  const maxDepth = input.maxDepth ?? 8;
  const signals = {
    frames: graph.byId.size - 1, nestedFrames: 0,
    layoutTables: 0, inlineHandlers: 0, hashLinks: 0,
    targetedNavigation: 0, postForms: 0,
  };
  for (const frame of graph.byId.values()) {
    if (frame.frameId !== 0 && frame.depth > 1) signals.nestedFrames += 1;
    for (const key of ["layoutTables", "inlineHandlers", "hashLinks",
      "targetedNavigation", "postForms"]) {
      signals[key] += frame.data?.signals?.[key] || 0;
    }
  }
  const categories = [];
  if (signals.frames) categories.push("legacy-frames");
  if (signals.layoutTables) categories.push("legacy-table-layout");
  if (signals.postForms) categories.push("legacy-form-post");
  if (signals.inlineHandlers || signals.hashLinks || signals.targetedNavigation) categories.push("legacy-script-navigation");
  const profile = categories.length === 0 ? "modern" :
    categories.length === 1 ? categories[0] : "hybrid";
  const makeNode = (frame) => ({
    path: frame.path, index: frame.index, status: frame.status,
    ...(frame.name ? { name: frame.name } : {}),
    ...(frame.id ? { id: frame.id } : {}),
    ...(frame.data?.readyState ? { readyState: frame.data.readyState.slice(0, 50) } : {}),
    signature: personalLegacySignature([frame.frameId, frame.url, frame.status, frame.data?.childElementCount || 0]),
    children: frame.depth < maxDepth ? frame.children.map(makeNode) : [],
  });
  const frames = maxDepth ? graph.root.children.map(makeNode) : [];
  const frameGraphSignature = personalLegacySignature([...graph.byId.values()].map((f) =>
    [f.frameId, f.parentFrameId, f.url, f.status]));
  const pageSignature = personalLegacySignature([
    graph.root.url, graph.root.data.title, graph.root.data.childElementCount, signals, frameGraphSignature,
  ]);
  throwIfAborted(signal, "profilePage", false);
  return { tabId: input.tabId, profile, signals,
    pageSignature, frameGraphSignature, frames,
    telemetry: { totalMs: Math.max(0, performance.now() - started),
      frameResolutionMs: Math.max(0, performance.now() - started), retries: 0 },
  };
}

// Index only actionable elements, not form field values or arbitrary private
// text. Selectors are unique within the actual selected frame document.
function collectPersonalLegacyIndex(expectedUrl, options) {
  if (location.href !== expectedUrl) return { stale: true };
  let root = document;
  try {
    if (options.rootSelector) root = document.querySelector(options.rootSelector);
  } catch {
    return { invalidSelector: true };
  }
  if (!root) return { missing: true };
  const selector = [
    "button", "a", "input:not([type='hidden'])", "textarea", "select", "summary",
    "[role='button']", "[role='link']", "[role='checkbox']", "[role='radio']",
    "[role='combobox']", "[role='option']", "[role='menuitem']", "[role='tab']",
    "[role='switch']", "[role='slider']", "[contenteditable='true']",
    "[class~='button']", "[class~='btn']", "[tabindex]:not([tabindex='-1'])",
    "[onclick]", "[data-action]",
  ].join(",");
  const attr = (element, name, cap = 256) =>
    (element.getAttribute(name) || "").slice(0, cap);
  const matches = [];
  for (const element of root.querySelectorAll(selector)) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const visible = style.display !== "none" && style.visibility !== "hidden" &&
      rect.width > 0 && rect.height > 0;
    if (options.visibleOnly && !visible) continue;
    const tag = element.tagName.toLowerCase();
    const type = attr(element, "type", 100).toLowerCase();
    const role = attr(element, "role", 100);
    // Never inspect field values; only a button's visible label may be indexed.
    const label = attr(element, "aria-label", 500) || attr(element, "title", 500) ||
      (tag === "input" && ["submit", "button", "reset"].includes(type)
        ? attr(element, "value", 500)
        : tag === "input" && type === "image" ? attr(element, "alt", 500)
        : tag === "input" || tag === "textarea" || tag === "select"
        ? attr(element, "placeholder", 500)
        : (element.innerText || element.textContent || "").replace(/\\s+/gu, " ").trim().slice(0, 500));
    const id = attr(element, "id");
    const name = attr(element, "name");
    if (options.query && ![label, id, name, role, type, tag].join(" ").toLowerCase()
      .includes(options.query.toLowerCase())) continue;
    matches.push({ element, tag, type, role, label, id, name, visible });
  }
  // Closed menu nodes never hide active controls at the tail of the document.
  if (!options.visibleOnly) matches.sort((a, b) => Number(b.visible) - Number(a.visible));
  const capped = matches.length > 5000;
  const boundedCount = Math.min(matches.length, 5000);
  const results = [];
  for (const { element, tag, type, role, label, id, name, visible }
    of matches.slice(options.offset || 0, Math.min(boundedCount,
      (options.offset || 0) + (options.limit || 500)))) {
    const uniqueSelector = () => {
      // Only build selectors for the requested page; verify ID uniqueness.
      if (id && CSS?.escape) {
        const byId = "#" + CSS.escape(id);
        if (document.querySelectorAll(byId).length === 1) return byId;
      }
      const parts = [];
      for (let node = element; node && node.nodeType === 1 && parts.length < 20;
        node = node.parentElement) {
        let position = 1;
        for (let previous = node.previousElementSibling; previous;
          previous = previous.previousElementSibling) {
          if (previous.tagName === node.tagName) position += 1;
        }
        parts.unshift(node.tagName.toLowerCase() + ":nth-of-type(" + position + ")");
      }
      const path = parts.join(" > ");
      const candidates = document.querySelectorAll(path);
      return candidates.length === 1 && candidates[0] === element ? path : null;
    };
    const path = uniqueSelector();
    if (!path) continue;
    globalThis.__mcpV3LegacyIndexElements ??= new WeakMap();
    let elementToken = globalThis.__mcpV3LegacyIndexElements.get(element);
    if (elementToken === undefined) {
      elementToken = (globalThis.__mcpV3LegacyIndexCounter || 0) + 1;
      globalThis.__mcpV3LegacyIndexCounter = elementToken;
      globalThis.__mcpV3LegacyIndexElements.set(element, elementToken);
    }
    let href;
    if (tag === "a" && element.getAttribute("href") !== null) {
      try {
        const url = new URL(element.getAttribute("href"), location.href);
        if (url.protocol === "https:" || url.protocol === "http:")
          href = (url.origin + url.pathname).slice(0, 2000);
      } catch {}
    }
    results.push({
      tag, text: label, visible, elementToken,
      enabled: !element.disabled && element.getAttribute("aria-disabled") !== "true",
      selector: path,
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(type ? { type } : {}),
      ...(role ? { role } : {}),
      ...(href ? { href } : {}),
      ...(attr(element, "target") ? { target: attr(element, "target") } : {}),
      ...(attr(element, "onclick") ? { onclickSignature: "inline-handler" } : {}),
      ...(attr(element, "aria-label", 500) ? { ariaLabel: attr(element, "aria-label", 500) } : {}),
      ...(attr(element, "title", 500) ? { title: attr(element, "title", 500) } : {}),
      ...(attr(element, "alt", 500) ? { alt: attr(element, "alt", 500) } : {}),
      ancestors: [],
    });
  }
  return { items: results, truncated: capped, totalCount: boundedCount };
}

async function domIndex(input, signal) {
  const start = performance.now();
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "domIndex", false);
  const graph = await inspectPersonalFrameGraph(chromeTabId);
  const framePath = input.framePath || [];
  const targets = [...graph.byId.values()].filter((entry) =>
    JSON.stringify(entry.path) === JSON.stringify(framePath));
  if (targets.length !== 1) {
    throw coded(targets.length ? "LOCATOR_AMBIGUOUS" : "FRAME_NOT_FOUND",
      "Frame path is not uniquely resolved in this Chrome tab.");
  }
  const frame = targets[0];
  if (!frame.data || frame.status !== "ready") {
    throw coded("FRAME_NOT_READY", "The selected Chrome frame is inaccessible or not ready.");
  }
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 500;
  if (!Number.isInteger(offset) || !Number.isInteger(limit) ||
      offset < 0 || offset > 1000000 || limit < 1 || limit > 2000) {
    throw coded("INVALID_ARGUMENT", "Invalid legacy DOM index pagination.");
  }
  let result;
  try {
    [result] = await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, frameIds: [frame.frameId] },
      func: collectPersonalLegacyIndex,
      args: [frame.url, {
        rootSelector: input.rootSelector, query: input.query,
        visibleOnly: input.visibleOnly !== false, offset, limit,
      }],
    });
  } catch {
    throw coded("FRAME_NOT_READY", "The selected document cannot be indexed.");
  }
  if (!result || result.frameId !== frame.frameId ||
      (frame.documentId && result.documentId !== frame.documentId) ||
      result.result?.stale) throw coded("FRAME_NOT_READY", "The frame navigated during indexing.");
  if (result.result?.invalidSelector) throw coded("INVALID_ARGUMENT", "Legacy root selector is not valid CSS.");
  if (result.result?.missing) throw coded("LOCATOR_NOT_FOUND", "Legacy index root selector did not match.");
  if (!Array.isArray(result.result?.items)) throw coded("FRAME_NOT_READY", "The frame returned an incomplete index.");
  const source = result.result.items;
  const profile = await profilePage({ tabId: input.tabId }, signal, graph);
  const seen = new Set();
  const refs = personalLegacyRefsByTab.get(chromeTabId) || new Map();
  if (!frame.documentId) throw coded("FRAME_NOT_READY", "Frame document identity unavailable.");
  if (refs.size + source.length > 10000) refs.clear();
  const items = source.map(({ elementToken, ...item }) => {
    if (!Number.isSafeInteger(elementToken) || elementToken < 1) {
      throw coded("FRAME_NOT_READY", "Legacy index element identity unavailable.");
    }
    const identity = { documentId: frame.documentId, frameId: frame.frameId,
      frameUrl: frame.url, framePath: [...framePath], selector: item.selector, elementToken };
    const ref = "lref_" + personalLegacySignature(identity);
    const prior = refs.get(ref);
    if (seen.has(ref) || (prior && JSON.stringify(prior) !== JSON.stringify(identity))) {
      throw coded("LOCATOR_AMBIGUOUS", "Legacy element index ref collided.");
    }
    seen.add(ref);
    refs.set(ref, identity);
    return { ...item, ref, framePath: [...framePath] };
  });
  personalLegacyRefsByTab.set(chromeTabId, refs);
  throwIfAborted(signal, "domIndex", false);
  return {
    tabId: input.tabId, framePath,
    pageSignature: profile.pageSignature, frameGraphSignature: profile.frameGraphSignature,
    items, truncated: Boolean(result.result.truncated || offset + limit < result.result.totalCount),
    offset, totalCount: result.result.totalCount,
    ...(offset + limit < result.result.totalCount ? { nextOffset: offset + limit } : {}),
    telemetry: { totalMs: Math.max(0, performance.now() - start),
      frameResolutionMs: Math.max(0, performance.now() - start),
      indexMs: Math.max(0, performance.now() - start), candidateCount: source.length, retries: 0 },
  };
}

// Legacy frame step probe. Executed inside the selected document; no synthetic
// DOM mutations, no credential field values and no cross-frame DOM access.
// Mutation steps only resolve, describe and scroll their target here; the
// action itself is dispatched afterwards as trusted CDP input.
function probePersonalLegacyReadStep(expectedUrl, step, selector) {
  if (location.href !== expectedUrl) return { stale: true };
  const locator = step.locator;
  const visible = (element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" &&
      style.opacity !== "0" && rect.width > 0 && rect.height > 0;
  };
  const buttonInput = (element) => element.tagName === "INPUT" &&
    ["submit", "button", "reset"].includes((element.getAttribute("type") || "").toLowerCase());
  const label = (element) =>
    (element.getAttribute("aria-label") || element.getAttribute("title") ||
      (buttonInput(element) ? element.value :
        element.tagName === "INPUT" && (element.getAttribute("type") || "").toLowerCase() === "image"
          ? element.getAttribute("alt") :
          ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)
            ? element.getAttribute("placeholder") : (element.innerText || element.textContent)) ||
      "").replace(/\\s+/gu, " ").trim();
  let candidates = [];
  if (locator) {
    try {
      if (selector) candidates = Array.from(document.querySelectorAll(selector));
      else if (locator.selector) candidates = Array.from(document.querySelectorAll(locator.selector));
      else if (locator.id) candidates = Array.from(document.querySelectorAll("[id]")).filter((e) => e.id === locator.id);
      else if (locator.name) candidates = Array.from(document.querySelectorAll("[name]")).filter((e) => e.getAttribute("name") === locator.name);
      else candidates = Array.from(document.querySelectorAll("button,a,input,textarea,select,summary,[role],[contenteditable],[onclick],[class~='button'],[class~='btn'],[tabindex]:not([tabindex='-1']),[data-action]"));
    } catch { return { invalidSelector: true }; }
    // Filter before bounding the matches. Hidden legacy submenus may contain
    // thousands of unrelated controls preceding the requested menu entry.
    candidates = candidates.filter((element) => {
      if (locator.id && element.id !== locator.id) return false;
      if (locator.name && element.getAttribute("name") !== locator.name) return false;
      if (locator.tag && element.tagName.toLowerCase() !== locator.tag.toLowerCase()) return false;
      if (locator.type && (element.getAttribute("type") || "").toLowerCase() !== locator.type.toLowerCase()) return false;
      if (locator.role && element.getAttribute("role") !== locator.role) return false;
      if (locator.target && element.getAttribute("target") !== locator.target) return false;
      if (locator.href && element.getAttribute("href") !== locator.href &&
          element.href !== locator.href) return false;
      if (locator.onclickSignature && !element.hasAttribute("onclick")) return false;
      if (locator.text) {
        const actual = label(element);
        const wanted = locator.text.replace(/\\s+/gu, " ").trim();
        if (locator.exact === false ? !actual.includes(wanted) : actual !== wanted) return false;
      }
      if (locator.ancestorText) {
        let matched = false;
        for (let parent = element.parentElement, depth = 0; parent && depth < 12 && parent !== document.body; parent = parent.parentElement, depth += 1) {
          if (parent.innerText?.includes(locator.ancestorText)) { matched = true; break; }
        }
        if (!matched) return false;
      }
      return true;
    });
    if (step.rootSelector) {
      let root;
      try { root = document.querySelector(step.rootSelector); } catch { return { invalidSelector: true }; }
      candidates = root ? candidates.filter((element) => root.contains(element)) : [];
    }
    // A legacy menu cell with an onclick often wraps a link with the same
    // text; keep the innermost match instead of reporting ambiguity.
    const visibleCandidates = candidates.filter(visible);
    if (visibleCandidates.length > 0) candidates = visibleCandidates;
    if (candidates.length > 2000) return { ambiguous: true };
    if (locator.text) {
      const matched = new Set(candidates);
      const containers = new Set();
      for (const element of candidates) {
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          if (matched.has(parent)) containers.add(parent);
        }
      }
      candidates = candidates.filter((element) => !containers.has(element));
    }
    if (locator.index !== undefined) {
      candidates = candidates[locator.index] ? [candidates[locator.index]] : [];
    } else if (candidates.length > 1) return { ambiguous: true,
      choices: candidates.slice(0, 8).map((node) => ({ label: label(node).slice(0, 100),
        id: (node.id || "").slice(0, 100), ancestor: (node.parentElement?.innerText || "").trim().slice(0, 100) })) };
  }
  const element = locator ? candidates[0] : document.body;
  if (step.expectedElementToken !== undefined &&
      globalThis.__mcpV3LegacyIndexElements?.get(element) !== step.expectedElementToken) {
    return { found: false };
  }
  const exists = !!element;
  const isVisible = exists && visible(element);
  const enabled = exists && !element.disabled && element.getAttribute("aria-disabled") !== "true";
  const text = exists ? label(element).slice(0, 20000) : "";
  if (["click", "fill", "select", "press"].includes(step.action)) {
    if (!exists) return { found: false };
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute("type") || "").toLowerCase();
    // The bridge classifies this descriptor with the shared dangerous-action
    // policy; it never contains field values.
    const form = element.form || element.closest?.("form");
    const formMethod = (element.getAttribute("formmethod") ||
      (form ? form.getAttribute("method") || "get" : "")).toLowerCase();
    // Only the native MisterT consultation controls qualify for the share grant.
    // A generic POST labelled Search is not proof of a consultation.
    let consultationToken;
    if (tag === "input" && type === "submit" && formMethod === "post" &&
        /^(Pesquisar|Pesquisar ou Inserir novo Registro)$/u.test(text) &&
        element.getAttribute("onclick") === "ISP_Submit_OnClick(this);" &&
        !element.getAttribute("formaction") && !element.getAttribute("formtarget") &&
        !element.getAttribute("formmethod") && form?.querySelector &&
        !form.querySelector("input[type=password]") && !form.getAttribute("onsubmit")) {
      try {
        const page = new URL(expectedUrl);
        const action = new URL(form.getAttribute("action"), expectedUrl);
        if (page.origin === action.origin && page.pathname === action.pathname &&
            /\\/MisterT\\.asp$/iu.test(page.pathname) &&
            action.searchParams.has("CTRL") && /^\\d+$/u.test(action.searchParams.get("R") || "")) {
          globalThis.__mcpV3LegacyConsultations ??= new WeakMap();
          let binding = globalThis.__mcpV3LegacyConsultations.get(element);
          if (!binding || binding.form !== form || binding.action !== action.href) {
            const token = (globalThis.__mcpV3LegacyConsultationCounter || 0) + 1;
            globalThis.__mcpV3LegacyConsultationCounter = token;
            binding = { form, action: action.href, token };
            globalThis.__mcpV3LegacyConsultations.set(element, binding);
          }
          consultationToken = binding.token;
        }
      } catch {}
    }
    const target = {
      label: text.replace(/\\s+/gu, " ").slice(0, 200),
      role: element.getAttribute("role") || (type ? tag + ":" + type : tag),
      submitLike: type === "submit" || type === "image" ||
        (tag === "button" && (!type || type === "submit") && !!element.form),
      frameUrl: expectedUrl.split(/[?#]/u)[0].slice(0, 2048),
      frameTitle: (document.title || "").slice(0, 200),
      ...(consultationToken !== undefined ? { consultationLabel: true, consultationToken } : {}),
      formMethod,
    };
    if (step.describeOnly) return { found: true, target };
    if (!enabled) return { disabled: true };
    const editable = tag === "textarea" || element.isContentEditable || (tag === "input" &&
      !["file", "hidden", "submit", "button", "radio", "checkbox", "reset", "image", "range", "color"].includes(type));
    if (step.action === "fill" && (!editable || element.readOnly ||
        element.getAttribute("aria-readonly") === "true")) return { notEditable: true };
    if (step.action === "fill" && element.isContentEditable && element.querySelector?.('[contenteditable="false"]')) {
      return { protectedTokens: true };
    }
    let option;
    if (step.action === "select") {
      if (tag !== "select" || element.multiple) return { notEditable: true };
      const options = Array.from(element.options || []).slice(0, 1000);
      const matches = options.filter((candidate) => !candidate.disabled &&
        (candidate.value === step.value ||
          (candidate.textContent || "").replace(/\\s+/gu, " ").trim() === step.value));
      if (matches.length !== 1) return matches.length ? { ambiguous: true } : { missingOption: true };
      const chosen = options.indexOf(matches[0]);
      option = { value: matches[0].value,
        moves: options.slice(0, chosen).filter((candidate) => !candidate.disabled).length };
    }
    // "nearest" leaves visible targets alone; scrolling here can also scroll
    // ancestor frames asynchronously, which the bridge waits out when mapping.
    // A rich editor renders its text over the bound input. Only a click may
    // target that verified surface; filling and key dispatch keep their guards.
    const editor = step.action === "click" &&
      (tag === "textarea" || element.isContentEditable || element.getAttribute("role") === "textbox")
      ? element.closest?.(".monaco-editor,.cm-editor") : null;
    const surface = editor?.isConnected && editor.contains?.(element) ? editor : element;
    surface.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = surface.getBoundingClientRect();
    const left = surface === element ? rect.left : Math.max(0, rect.left);
    const top = surface === element ? rect.top : Math.max(0, rect.top);
    const right = surface === element ? rect.left + rect.width : Math.min(innerWidth, rect.left + rect.width);
    const bottom = surface === element ? rect.top + rect.height : Math.min(innerHeight, rect.top + rect.height);
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    if (!visible(surface) || right <= left || bottom <= top ||
        !Number.isFinite(x) || !Number.isFinite(y) ||
        x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { invisible: true };
    const hit = document.elementFromPoint(x, y);
    const editorHit = surface !== element && hit && surface.contains(hit) &&
      hit.closest?.(".monaco-editor,.cm-editor") === surface &&
      !hit.closest?.('a[href],button,[role="button"],[role="link"],[role="menuitem"],input,select,textarea');
    if (!hit || (hit !== element && !element.contains(hit) && !editorHit)) return { obscured: true };
    // Remember the resolved element in this extension world only, so focus
    // and select results can be verified without re-resolving the locator.
    globalThis.__mcpV3LegacyActionTarget = element;
    const keyEvents = Boolean(element.onkeyup || element.onkeydown || element.onkeypress ||
      element.hasAttribute?.("onkeyup") || element.hasAttribute?.("onkeydown") || element.hasAttribute?.("onkeypress"));
    return { found: true, target, point: { x, y }, editable, keyEvents,
      viewport: { width: innerWidth, height: innerHeight }, ...(option ? { option } : {}) };
  }
  const pageText = (document.body?.innerText || "").slice(0, 50000);
  const textMatches = !step.text || pageText.includes(step.text);
  const state = step.state || "exists";
  const satisfied = state === "ready" ? document.readyState !== "loading" :
    state === "hidden" ? !isVisible : state === "visible" ? isVisible : exists;
  if (step.action === "waitFor") return { found: exists, satisfied: satisfied && textMatches };
  if (step.action === "assert") {
    let asserted = false;
    if (step.condition === "frameReady") asserted = document.readyState !== "loading";
    else if (step.condition === "exists") asserted = exists;
    else if (step.condition === "visible") asserted = isVisible;
    else if (step.condition === "enabled") asserted = enabled;
    else if (step.condition === "textEquals") asserted = exists && text === step.expected;
    else if (step.condition === "textContains") asserted = exists && text.includes(step.expected);
    return { asserted };
  }
  if (!exists) return { found: false };
  const format = step.format || "text";
  const result = format === "html" ? element.outerHTML || element.innerHTML || "" :
    format === "json" ? { text, tag: element.tagName.toLowerCase() } :
      (element.innerText || element.textContent || "");
  if (JSON.stringify(result).length > 32000) return { tooLarge: true };
  return { found: true, value: result };
}

// Map a frame-local CSS point into the parent document. The host element is
// matched by the child's window name or URL plus its exact viewport size, so
// sibling frames cannot be confused; transformed, ambiguous or obscured hosts
// fail closed instead of producing a misdirected native click.
function probePersonalChildFramePoint(expectedUrl, child, localPoint, allowScroll) {
  if (location.href !== expectedUrl) return { stale: true };
  // Chrome sizes an out-of-process frame a moment after creating it. Until then
  // its viewport is empty: nothing in it can be measured, and scrolling it would
  // only move the page to a meaningless offset.
  if (!(innerWidth > 0 && innerHeight > 0)) return { unsized: true };
  const hosts = Array.from(document.querySelectorAll("iframe,frame")).slice(0, 200);
  let candidates = child.name ? hosts.filter((node) => node.getAttribute("name") === child.name) : [];
  if (candidates.length === 0) candidates = hosts.filter((node) => node.src === child.url);
  const metrics = (node) => {
    const style = getComputedStyle(node);
    return { style, rect: node.getBoundingClientRect(),
      padLeft: parseFloat(style.paddingLeft) || 0, padTop: parseFloat(style.paddingTop) || 0,
      width: node.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
      height: node.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0) };
  };
  const named = candidates;
  candidates = candidates.filter((node) => {
    const measured = metrics(node);
    return Math.abs(measured.width - child.width) <= 2 && Math.abs(measured.height - child.height) <= 2;
  });
  if (candidates.length !== 1) {
    return { ambiguous: candidates.length > 1, missing: candidates.length === 0,
      sizes: named.slice(0, 4).map((node) => {
        const measured = metrics(node);
        return Math.round(measured.width) + "x" + Math.round(measured.height);
      }) };
  }
  const host = candidates[0];
  const locate = () => {
    const measured = metrics(host);
    return { measured, x: measured.rect.left + host.clientLeft + measured.padLeft + localPoint.x,
      y: measured.rect.top + host.clientTop + measured.padTop + localPoint.y };
  };
  let point = locate();
  if (point.measured.style.transform !== "none" ||
      Math.abs(point.measured.rect.width - host.offsetWidth) > 2 ||
      Math.abs(point.measured.rect.height - host.offsetHeight) > 2) return { unsupported: true };
  if (allowScroll && (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight)) {
    host.scrollIntoView({ block: "nearest", inline: "nearest" });
    point = locate();
  }
  if (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight) {
    return { outside: true, at: Math.round(point.x) + "," + Math.round(point.y), size: innerWidth + "x" + innerHeight };
  }
  const covering = document.elementFromPoint(point.x, point.y);
  if (covering !== host) return { obscured: true, by: String(covering?.tagName || "nothing").toLowerCase().slice(0, 40) };
  return { x: point.x, y: point.y, viewport: { width: innerWidth, height: innerHeight } };
}

// Scrolls requested by a frame propagate to out-of-process ancestors
// asynchronously, so the chain is re-measured until two passes agree. Chrome
// gives a new out-of-process frame its size a moment after creating it, and on
// a busy machine that can take seconds: until then the frame reports an empty
// viewport and the mapping waits for it. A host still outside a sized frame's
// viewport has its ancestors scrolled to it from the top, and the mapping is
// retried for a moment before refusing.
async function resolvePersonalFramePoint(chromeTabId, graph, frame, localPoint, viewport, signal) {
  let previous;
  for (let outside = 0, unsized = 0; !previous;) {
    try {
      previous = await mapPersonalFramePoint(chromeTabId, graph, frame, localPoint, viewport, true);
    } catch (error) {
      if (error?.unsized && unsized < 100) unsized += 1;
      else if (error?.outsideViewport && outside < 10) outside += 1;
      else throw error;
      await revealPersonalFrameChain(chromeTabId, graph, frame);
      await delay(100, signal);
    }
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await delay(50, signal);
    const point = await mapPersonalFramePoint(chromeTabId, graph, frame, localPoint, viewport, false);
    if (Math.abs(point.x - previous.x) <= 1 && Math.abs(point.y - previous.y) <= 1) return point;
    previous = point;
  }
  throw coded("STATE_NOT_REACHED", "Frame geometry did not settle; the page is still scrolling or animating.");
}

async function revealPersonalFrameChain(chromeTabId, graph, frame) {
  const chain = [];
  for (let current = frame; current.frameId !== 0 && chain.length < 16;) {
    const parent = graph.byId.get(current.parentFrameId);
    if (!parent) break;
    chain.unshift({ parent, child: current });
    current = parent;
  }
  for (const { parent, child } of chain) {
    await executeOwnedPersonalScript({
      target: { tabId: chromeTabId, frameIds: [parent.frameId] },
      func: revealPersonalChildFrame,
      args: [parent.url, { name: child.data?.name || "", url: child.url }],
    }).catch(() => undefined);
  }
}

// Only scrolls; the click point is still measured and verified afterwards.
function revealPersonalChildFrame(expectedUrl, child) {
  if (location.href !== expectedUrl || !(innerWidth > 0 && innerHeight > 0)) return false;
  const hosts = Array.from(document.querySelectorAll("iframe,frame")).slice(0, 200);
  let candidates = child.name ? hosts.filter((node) => node.getAttribute("name") === child.name) : [];
  if (candidates.length === 0) candidates = hosts.filter((node) => node.src === child.url);
  if (candidates.length !== 1) return false;
  candidates[0].scrollIntoView({ block: "center", inline: "center" });
  return true;
}

async function mapPersonalFramePoint(chromeTabId, graph, frame, localPoint, viewport, allowScroll) {
  let current = frame;
  let point = localPoint;
  let size = viewport;
  for (let depth = 0; current.frameId !== 0; depth += 1) {
    if (depth >= 16) throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Legacy frame nesting exceeds sixteen levels.");
    const parent = graph.byId.get(current.parentFrameId);
    if (!parent || parent.status !== "ready") {
      throw coded("FRAME_NOT_READY", "A parent frame is not scriptable, so its geometry cannot be verified.");
    }
    let mapped;
    try {
      [mapped] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId, frameIds: [parent.frameId] },
        func: probePersonalChildFramePoint,
        args: [parent.url, { name: current.data?.name || "", url: current.url,
          width: size.width, height: size.height }, point, allowScroll],
      });
    } catch {
      throw coded("FRAME_NOT_READY", "Parent frame geometry cannot be inspected.");
    }
    if (!mapped || mapped.frameId !== parent.frameId ||
        (parent.documentId && mapped.documentId !== parent.documentId) || mapped.result?.stale) {
      throw coded("FRAME_NOT_READY", "A parent frame navigated while mapping the action point.");
    }
    const result = mapped.result;
    if (result?.unsized) {
      const error = coded("FRAME_NOT_READY", "Chrome has not given a frame on the way to the target a size yet " +
        "(its viewport is 0x0), so the action point cannot be verified.");
      error.unsized = true;
      throw error;
    }
    if (!Number.isFinite(result?.x) || !Number.isFinite(result?.y)) {
      // Say which check failed, so a refusal in the user's Chrome can be diagnosed.
      const error = coded(result?.ambiguous ? "LOCATOR_AMBIGUOUS" : "BROWSER_CAPABILITY_UNSUPPORTED",
        result?.ambiguous ? "Several frame hosts match the frame's name or address and size." :
          result?.missing ? "No frame host matches the frame's name or address and its " + size.width + "x" +
            size.height + " size (found " + (result.sizes?.join(", ") || "none") + ")." :
            result?.outside ? "The frame host is outside the viewport even after scrolling (point " + result.at +
              ", viewport " + result.size + ")." :
              result?.obscured ? "Another element (" + result.by + ") covers the frame host at the action point." :
                "The frame host is transformed or scaled, so a native click could miss it.");
      error.outsideViewport = result?.outside === true;
      throw error;
    }
    point = { x: result.x, y: result.y };
    size = result.viewport;
    current = parent;
  }
  return point;
}

function verifyPersonalLegacyActionTarget(expectedUrl, mode, value) {
  if (location.href !== expectedUrl) return false;
  const element = globalThis.__mcpV3LegacyActionTarget;
  if (!element?.isConnected) return false;
  if (mode === "value") return element.value === value;
  if (mode === "scriptFocus") element.focus({ preventScroll: true });
  const focused = document.activeElement === element ||
    (element.isContentEditable && element.contains(document.activeElement));
  if (mode === "fillFocus" && focused) {
    if (element.disabled || element.readOnly || element.getAttribute("aria-readonly") === "true" ||
        element.getAttribute("aria-disabled") === "true") return "notEditable";
    if (element.isContentEditable && element.querySelector?.('[contenteditable="false"]')) return "protectedTokens";
  }
  return focused;
}

// Observe frame navigations caused by one action. Settling waits for every
// started navigation to finish, or for a short quiet period when none starts.
function watchPersonalFrameNavigations(chromeTabId) {
  const pending = new Set();
  let navigations = 0;
  const begin = (details) => {
    if (details.tabId !== chromeTabId) return;
    pending.add(details.frameId);
    navigations += 1;
  };
  const end = (details) => {
    if (details.tabId === chromeTabId) pending.delete(details.frameId);
  };
  chrome.webNavigation.onBeforeNavigate.addListener(begin);
  chrome.webNavigation.onCompleted.addListener(end);
  chrome.webNavigation.onErrorOccurred.addListener(end);
  return {
    async settle(deadline, signal, quietMs) {
      const quietUntil = Date.now() + quietMs;
      while (pending.size > 0 || (navigations === 0 && Date.now() < quietUntil)) {
        if (Date.now() >= deadline) {
          throw coded("STATE_NOT_REACHED", "A frame navigation started by a legacy action did not finish before the deadline.");
        }
        await delay(50, signal);
      }
    },
    dispose() {
      chrome.webNavigation.onBeforeNavigate.removeListener(begin);
      chrome.webNavigation.onCompleted.removeListener(end);
      chrome.webNavigation.onErrorOccurred.removeListener(end);
    },
  };
}

function personalLegacyEnter(key) {
  return String(key).trim().split(/\\s+/u).some((chord) =>
    /^(?:enter|return|numpadenter)$/iu.test(chord.split("+").pop().trim()));
}

// Resolve a mutation step's frame and target without acting. Frames that are
// still loading after an earlier step are awaited until waitUntil.
async function probePersonalLegacyTarget(input, chromeTabId, step, describeOnly, waitUntil, signal, started) {
  const framePath = step.framePath || [];
  while (true) {
    throwIfAborted(signal, "frameSequence", started);
    let graph;
    try { graph = await inspectPersonalFrameGraph(chromeTabId); }
    catch (error) {
      if (error?.code !== "FRAME_NOT_READY" || Date.now() >= waitUntil) throw error;
      await delay(150, signal);
      continue;
    }
    const matches = [...graph.byId.values()].filter((entry) =>
      JSON.stringify(entry.path) === JSON.stringify(framePath));
    if (matches.length !== 1 || matches[0].status !== "ready") {
      if (Date.now() >= waitUntil) throw coded("FRAME_NOT_READY", "Selected legacy frame is missing or inaccessible.");
      await delay(150, signal);
      continue;
    }
    const frame = matches[0];
    let selector;
    let expectedElementToken;
    if (step.locator?.ref) {
      const cached = personalLegacyRefsByTab.get(chromeTabId)?.get(step.locator.ref);
      if (!cached || !frame.documentId || cached.documentId !== frame.documentId ||
          cached.frameId !== frame.frameId || cached.frameUrl !== frame.url ||
          JSON.stringify(cached.framePath) !== JSON.stringify(framePath)) {
        throw coded("LOCATOR_NOT_FOUND", "Legacy element reference is stale or invalid.");
      }
      selector = cached.selector;
      expectedElementToken = cached.elementToken;
    }
    let observation;
    try {
      [observation] = await executeOwnedPersonalScript({
        target: { tabId: chromeTabId, frameIds: [frame.frameId] },
        func: probePersonalLegacyReadStep,
        args: [frame.url, { ...step, describeOnly, expectedElementToken }, selector ?? null],
      });
    } catch {
      throw coded("FRAME_NOT_READY", "Legacy frame document is not accessible.");
    }
    if (!observation || observation.frameId !== frame.frameId ||
        (frame.documentId && observation.documentId !== frame.documentId) ||
        observation.result?.stale) {
      throw coded("FRAME_NOT_READY", "Legacy frame navigated while resolving the action target.");
    }
    const observed = observation.result;
    if (observed?.invalidSelector) throw coded("INVALID_ARGUMENT", "Legacy locator selector is not valid.");
    if (observed?.ambiguous) throw coded("LOCATOR_AMBIGUOUS", "Legacy locator or option matched several candidates. " + JSON.stringify(observed.choices || []));
    if (observed?.missingOption) throw coded("INVALID_ARGUMENT", "Requested select option does not exist.");
    if (observed?.protectedTokens) {
      throw coded("ACTION_BLOCKED_BY_POLICY", "This rich editor contains protected tokens. Replacement could delete the tokens.");
    }
    if (!observed?.found) {
      const reason = observed?.obscured ? "obscured" : observed?.invisible ? "outside viewport or hidden" :
        observed?.disabled ? "disabled" : observed?.notEditable ? "not editable" : "missing or stale";
      throw coded("LOCATOR_NOT_FOUND", "Legacy action target: " + reason +
        ". No native input was dispatched for this step. Refresh browser_dom_index before retrying.");
    }
    return { graph, frame, observed };
  }
}

// Describe every click/Enter target before any step runs, so the bridge can
// require confirmation for dangerous targets without a partial batch.
async function preflightPersonalLegacyTargets(input, chromeTabId, signal) {
  const targets = [];
  for (const [index, step] of input.steps.entries()) {
    const enter = step.action === "press" && personalLegacyEnter(step.key);
    if (step.action !== "click" && !enter) continue;
    if (!step.locator) {
      targets.push({ index, label: "keyboard:Enter", role: "keyboard", submitLike: true });
      continue;
    }
    let resolved;
    try {
      resolved = await probePersonalLegacyTarget(input, chromeTabId, step, true, Date.now(), signal, false);
    } catch (error) {
      const deferred = step.action === "click" && typeof step.locator?.text === "string" &&
        input.steps.slice(0, index).some((earlier) => earlier.action === "waitFor" &&
          earlier.locator?.text === step.locator.text &&
          JSON.stringify(earlier.framePath || []) === JSON.stringify(step.framePath || []));
      if (deferred && ["FRAME_NOT_READY", "LOCATOR_NOT_FOUND"].includes(error?.code)) {
        targets.push({ index, label: step.locator.text, role: "deferred",
          submitLike: false, deferred: true });
        continue;
      }
      if (!["FRAME_NOT_READY", "LOCATOR_NOT_FOUND"].includes(error?.code)) throw error;
      throw coded(error.code, "Click/Enter target of step " + index +
        " must exist when the sequence starts so it can be confirmed; split the sequence after navigation. " +
        String(error.message || ""));
    }
    targets.push({ index, ...resolved.observed.target,
      ...(resolved.observed.target.consultationLabel && resolved.frame.documentId
        ? { consultationDocumentId: resolved.frame.documentId } : {}) });
  }
  return targets;
}

async function runPersonalLegacyMutation(input, chromeTabId, index, step, expected, deadline, signal, started) {
  const tab = await chrome.tabs.get(chromeTabId);
  if (tab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The owned tab navigated away from the confirmed page.");
  }
  const enter = step.action === "press" && personalLegacyEnter(step.key);
  const keys = step.action === "press" ? String(step.key).trim().split(/\\s+/u).map(parseChromeKey) : [];
  if (keys.length > 100) throw coded("LIMIT_EXCEEDED", "Chrome key sequence exceeds 100 inputs.");
  const debuggee = { tabId: chromeTabId };
  let attached = false;
  let held;
  let interrupted;
  let pressed = false;
  let dispatched = started;
  const sendInput = async (method, params) => {
    throwIfAborted(signal, "frameSequence", dispatched);
    if (params.type === "mousePressed" || params.type === "keyDown") pressed = true;
    dispatched = true;
    await waitPersonalInputAcknowledgement(
      sendScopedPersonalCommand(debuggee, method, params), signal, "frameSequence",
      value => { interrupted = value; });
    if (params.type === "mouseReleased" || params.type === "keyUp") pressed = false;
  };
  let holding = false;
  let watcher;
  const release = async () => {
    if (!holding) return;
    holding = false;
    if (interrupted) await recoverInterruptedPersonalInput(debuggee, attached, held, interrupted, undefined, pressed);
    else await detachGuardedDebugger(debuggee, attached).catch(() => undefined);
  };
  try {
    try {
      // A fresh attach shows Chrome's debugging infobar, which shrinks the page and
      // every frameset row; geometry is measured only once that settles, or native
      // input would land on stale coordinates.
      attached = await attachGuardedDebugger(debuggee);
      holding = true;
      held = globalThis.__mcpV3PersonalTaskDebuggers?.get(String(chromeTabId));
      if (attached || takeFreshPersonalDebugger(debuggee)) await settlePersonalViewport(debuggee, signal);
    } catch (error) {
      if (error?.code) throw error;
      throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Native legacy frame input is unavailable or the debugger is occupied.");
    }
    const resolved = step.action !== "press" || step.locator
      ? await probePersonalLegacyTarget(input, chromeTabId, step, false,
        Math.min(deadline, Date.now() + 10000), signal, started)
      : undefined;
    const observed = resolved?.observed;
    if (step.action === "click" || enter) {
      const target = observed?.target ?? { label: "keyboard:Enter", role: "keyboard", submitLike: true };
      if (expected?.deferred) {
        const pageContext = { url: resolved.frame.url, title: resolved.frame.data?.title };
        const dangerous = target.submitLike || !target.label ||
          classifyPageContext(pageContext) || classifyDangerousAction({ ref: "",
            role: target.role, name: target.label }, pageContext) ||
          classifyDangerousLabel(foldText(target.label));
        if (dangerous || target.label !== expected.label) {
          throw coded("ACTION_BLOCKED_BY_POLICY", "Deferred legacy target requires fresh observation and confirmation. Do not replay earlier completed steps.");
        }
      } else if (!expected || expected.label !== target.label || expected.role !== target.role ||
          expected.submitLike !== target.submitLike || expected.formMethod !== target.formMethod ||
          expected.frameUrl !== target.frameUrl || expected.frameTitle !== target.frameTitle ||
          expected.consultationLabel !== target.consultationLabel ||
          expected.consultationToken !== target.consultationToken ||
          (expected.consultationDocumentId !== undefined && expected.consultationDocumentId !== resolved?.frame.documentId)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The legacy target of step " + index + " changed after preflight.");
      }
    }
    const point = resolved
      ? await resolvePersonalFramePoint(chromeTabId, resolved.graph, resolved.frame, observed.point,
        observed.viewport, signal)
      : undefined;
    // Input routed into an out-of-process frame is acknowledged before that
    // renderer applies it, so focus/value checks poll briefly before failing.
    const verify = async (mode, value) => {
      for (let attempt = 0; ; attempt += 1) {
        const [check] = await executeOwnedPersonalScript({
          target: { tabId: chromeTabId, frameIds: [resolved.frame.frameId] },
          func: verifyPersonalLegacyActionTarget, args: [resolved.frame.url, mode, value ?? null],
        });
        if (!check || check.frameId !== resolved.frame.frameId ||
            (resolved.frame.documentId && check.documentId !== resolved.frame.documentId)) return false;
        if (mode === "fillFocus" && check.result === "protectedTokens") {
          throw coded("ACTION_BLOCKED_BY_POLICY", "This rich editor contains protected tokens. Replacement could delete the tokens.");
        }
        if (mode === "fillFocus" && check.result === "notEditable") {
          throw coded("LOCATOR_NOT_FOUND", "The intended field is no longer editable.");
        }
        if (check.result === true) return true;
        if (attempt >= 10 || mode === "scriptFocus") return false;
        await delay(50, signal);
      }
    };
    watcher = watchPersonalFrameNavigations(chromeTabId);
    try {
      throwIfAborted(signal, "frameSequence", started);
      const current = await chrome.tabs.get(chromeTabId);
      if (current.url !== input.guard.url) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "The owned tab navigated before native input.");
      }
      const dispatchKey = async (key) => {
        await sendInput("Input.dispatchKeyEvent", {
          type: "keyDown", key: key.key, code: key.code,
          windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode,
          modifiers: key.modifiers, ...(key.text ? { text: key.text } : {}),
        });
        await sendInput("Input.dispatchKeyEvent", {
          type: "keyUp", key: key.key, code: key.code,
          windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode,
          modifiers: key.modifiers,
        });
      };
      const clickPoint = async () => {
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await sendInput("Input.dispatchMouseEvent", {
            type, x: point.x, y: point.y, button: type === "mouseMoved" ? "none" : "left",
            buttons: type === "mousePressed" ? 1 : 0, clickCount: 1,
          });
        }
      };
      if (step.action === "click") {
        await clickPoint();
      } else if (step.action === "fill") {
        await clickPoint();
        if (!(await verify("fillFocus"))) throw coded("FRAME_NOT_READY", "The legacy field did not receive native focus.");
        await dispatchKey({ key: "a", code: "KeyA", keyCode: 65, modifiers: 2 });
        await dispatchKey({ key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
        if (observed?.keyEvents) await insertPersonalTextWithKeys(debuggee, step.value, signal, sendInput);
        else await sendInput("Input.insertText", { text: step.value });
      } else if (step.action === "select") {
        if (!(await verify("value", observed.option.value))) {
          await clickPoint();
          await dispatchKey({ key: "Home", code: "Home", keyCode: 36, modifiers: 0 });
          for (let move = 0; move < observed.option.moves; move += 1) {
            throwIfAborted(signal, "frameSequence", true);
            await dispatchKey({ key: "ArrowDown", code: "ArrowDown", keyCode: 40, modifiers: 0 });
          }
          await dispatchKey({ key: "Enter", code: "Enter", keyCode: 13, modifiers: 0 });
          if (!(await verify("value", observed.option.value))) {
            throw coded("STATE_NOT_REACHED", "The legacy select did not take the requested option.");
          }
        }
      } else {
        if (resolved) {
          if (observed.editable) await clickPoint();
          if (!(await verify(observed.editable ? "focus" : "scriptFocus"))) {
            throw coded("FRAME_NOT_READY", "The legacy key target did not receive focus.");
          }
        }
        for (const key of keys) {
          throwIfAborted(signal, "frameSequence", true);
          await dispatchKey(key);
        }
      }
    } catch (error) {
      if (pressed && !interrupted) interrupted = Promise.resolve();
      if (interrupted) throw coded("EXECUTION_OUTCOME_UNKNOWN", "CDP legacy frame input interrupted; inspect before another mutation.");
      if (error?.code) throw error;
      throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Native legacy frame input is unavailable or the debugger is occupied.");
    } finally {
      await release();
    }
    // Text entry rarely navigates; other actions get a short window to start one.
    await watcher.settle(deadline, signal, step.action === "fill" ? 0 : 400);
  } finally {
    await release();
    watcher?.dispose();
  }
  return { index, action: step.action, completed: true, strategy: "chrome-frame-native-input" };
}

async function frameSequence(input, signal) {
  const started = performance.now();
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 20) {
    throw coded("INVALID_ARGUMENT", "Legacy sequence requires one to twenty steps.");
  }
  const reads = ["index", "extract", "assert", "waitFor"];
  const mutations = input.steps.filter((step) => !reads.includes(step.action));
  if (mutations.some((step) => !["click", "fill", "select", "press"].includes(step.action))) {
    throw coded("INVALID_ARGUMENT", "Unknown legacy frame sequence action.");
  }
  // Mutations run only behind the bridge's page guard: a preflight call
  // describes every click/Enter target, and the execute call must observe the
  // same targets (now confirmed) before the first step runs.
  if (mutations.length > 0 && (!input.guard?.url ||
      (input.phase !== "preflight" && input.phase !== "execute"))) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Legacy frame mutations require a bridge page guard and preflight.");
  }
  const chromeTab = mutations.length > 0 ? await chrome.tabs.get(chromeTabId) : undefined;
  if (chromeTab && chromeTab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The owned tab changed since the last snapshot.");
  }
  const targets = mutations.length > 0 ? await preflightPersonalLegacyTargets(input, chromeTabId, signal) : [];
  if (input.phase === "preflight") {
    return { tabId: input.tabId, completed: true,
      steps: targets.map(({ index, ...target }) => ({ index, action: input.steps[index].action,
        completed: true, value: target, strategy: "chrome-frame-preflight" })),
      telemetry: { totalMs: Math.max(0, performance.now() - started),
        strategy: "chrome-frame-preflight", retries: 0 } };
  }
  const expected = new Map((Array.isArray(input.expectedTargets) ? input.expectedTargets : [])
    .map((target) => [target.index, target]));
  if (expected.size !== targets.length || targets.some((target) => {
    const confirmed = expected.get(target.index);
    return !confirmed || confirmed.label !== target.label || confirmed.role !== target.role ||
      confirmed.submitLike !== target.submitLike || confirmed.formMethod !== target.formMethod ||
      confirmed.frameUrl !== target.frameUrl || confirmed.frameTitle !== target.frameTitle ||
      confirmed.consultationLabel !== target.consultationLabel ||
      confirmed.consultationToken !== target.consultationToken ||
      confirmed.consultationDocumentId !== target.consultationDocumentId ||
      Boolean(confirmed.deferred) !== Boolean(target.deferred);
  })) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Legacy click/Enter targets changed since preflight; nothing was executed.");
  }
  const timeout = Math.min(120000, Math.max(1, input.timeoutMs ?? 30000));
  const deadline = Date.now() + timeout;
  const done = [];
  let mutated = false;
  for (const [index, step] of input.steps.entries()) {
    throwIfAborted(signal, "frameSequence", mutated);
    if (Date.now() >= deadline) throw coded("STATE_NOT_REACHED", "Legacy frame sequence deadline exceeded.");
    const framePath = step.framePath || [];
    if (!reads.includes(step.action)) {
      mutated = true;
      try {
        done.push(await runPersonalLegacyMutation(input, chromeTabId, index, step,
          expected.get(index), deadline, signal, done.length > 0));
      } catch (error) {
        if (done.length === 0 || !error?.code) throw error;
        throw coded(error.code, error.message + " Completed step indexes: [" +
          done.map((item) => item.index).join(",") + "].");
      }
      continue;
    }
    if (step.action === "index") {
      const value = await domIndex({ tabId: input.tabId, framePath,
        rootSelector: step.rootSelector, query: step.query,
        offset: step.offset, limit: step.limit, visibleOnly: step.visibleOnly }, signal);
      done.push({ index, action: step.action, completed: true,
        value: { items: value.items, truncated: value.truncated, totalCount: value.totalCount },
        strategy: "chrome-web-navigation-index" });
      continue;
    }
    const waitDeadline = step.action === "waitFor"
      ? Math.min(deadline, Date.now() + (step.timeoutMs ?? 10000)) : deadline;
    while (true) {
      throwIfAborted(signal, "frameSequence", index > 0);
      if (Date.now() >= (step.action === "waitFor" ? waitDeadline : deadline)) {
        throw coded("STATE_NOT_REACHED", "Legacy frame state did not reach the requested condition.");
      }
      let graph;
      try { graph = await inspectPersonalFrameGraph(chromeTabId); }
      catch (error) {
        if (step.action !== "waitFor" || error?.code !== "FRAME_NOT_READY") throw error;
        await delay(150, signal);
        continue;
      }
      const candidates = [...graph.byId.values()].filter((entry) =>
        JSON.stringify(entry.path) === JSON.stringify(framePath));
      if (candidates.length !== 1 || candidates[0].status !== "ready") {
        if (step.action !== "waitFor") throw coded("FRAME_NOT_READY", "Selected legacy frame is missing or inaccessible.");
        await delay(150, signal);
        continue;
      }
      const frame = candidates[0];
      let selector;
      let expectedElementToken;
      if (step.locator?.ref) {
        const cached = personalLegacyRefsByTab.get(chromeTabId)?.get(step.locator.ref);
        if (!cached || !frame.documentId || cached.documentId !== frame.documentId ||
            cached.frameId !== frame.frameId || cached.frameUrl !== frame.url ||
            JSON.stringify(cached.framePath) !== JSON.stringify(framePath)) {
          throw coded("LOCATOR_NOT_FOUND", "Legacy element reference is stale or invalid.");
        }
        selector = cached.selector;
        expectedElementToken = cached.elementToken;
      }
      let observation;
      try {
        [observation] = await executeOwnedPersonalScript({
          target: { tabId: chromeTabId, frameIds: [frame.frameId] },
          func: probePersonalLegacyReadStep,
          args: [frame.url, { ...step, expectedElementToken }, selector ?? null],
        });
      } catch {
        if (step.action !== "waitFor") throw coded("FRAME_NOT_READY", "Legacy frame document is not accessible.");
        await delay(150, signal);
        continue;
      }
      if (!observation || observation.frameId !== frame.frameId ||
          (frame.documentId && observation.documentId !== frame.documentId) ||
          observation.result?.stale) {
        if (step.action !== "waitFor") throw coded("FRAME_NOT_READY", "Legacy frame navigated during observation.");
        await delay(150, signal);
        continue;
      }
      const observed = observation.result;
      if (observed?.invalidSelector) throw coded("INVALID_ARGUMENT", "Legacy locator selector is not valid.");
      if (observed?.ambiguous) throw coded("LOCATOR_AMBIGUOUS", "Legacy locator matched several elements. " + JSON.stringify(observed.choices || []));
      if (observed?.tooLarge) throw coded("LIMIT_EXCEEDED", "Legacy extraction exceeds its bounded output.");
      if (step.action === "waitFor" && !observed?.satisfied) {
        await delay(150, signal);
        continue;
      }
      if (step.action === "assert" && !observed?.asserted) {
        throw coded("STATE_NOT_REACHED", "Legacy assertion failed at step " + index + ".");
      }
      if (step.action === "extract" && !observed?.found) {
        throw coded("LOCATOR_NOT_FOUND", "Legacy extraction target does not exist.");
      }
      done.push({ index, action: step.action, completed: true,
        ...(step.action === "extract" ? { value: observed.value } : {}),
        strategy: "chrome-frame-script-read" });
      break;
    }
  }
  return { tabId: input.tabId, completed: true, steps: done,
    telemetry: { totalMs: Math.max(0, performance.now() - started),
      strategy: mutated ? "chrome-frame-native-input" : "chrome-frame-readonly", retries: 0 } };
}

// Legacy menu paths. Each label is awaited (menus expand asynchronously),
// described and clicked with trusted input; a level whose next label is
// already visible is not clicked again, so an expanded menu is not collapsed.
// Form submit controls are refused unless the bridge confirmed the path.
async function navigatePath(input, signal) {
  const started = performance.now();
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  if (!input.guard?.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Legacy navigation requires a bridge page guard.");
  }
  const tab = await chrome.tabs.get(chromeTabId);
  if (tab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "The owned tab changed since the last snapshot.");
  }
  const segmented = Array.isArray(input.segments) && input.segments.length > 0;
  const segments = segmented ? input.segments : [{ framePath: input.sourceFramePath || [], path: input.path,
    ...(input.targetFramePath ? { targetFramePath: input.targetFramePath } : {}) }];
  if (segments.length > 10 || segments.some((segment) => !Array.isArray(segment.path) || segment.path.length < 1) ||
      segments.reduce((total, segment) => total + segment.path.length, 0) > 10) {
    throw coded("INVALID_ARGUMENT", "A legacy path has one to ten levels in at most ten segments.");
  }
  const deadline = Date.now() + Math.min(120000, Math.max(1, input.timeoutMs ?? 60000));
  const remaining = () => Math.max(1, deadline - Date.now());
  const read = (step) => frameSequence({ tabId: input.tabId, steps: [step], timeoutMs: remaining() }, signal);
  const resolved = [];
  const segmentResults = [];
  let level = 0;
  let mutated = false;
  try {
    for (const [segmentIndex, segment] of segments.entries()) {
      const segmentStarted = performance.now();
      const framePath = segment.framePath || [];
      const scope = { framePath, ...(segment.rootSelector ? { rootSelector: segment.rootSelector } : {}) };
      for (const [position, label] of segment.path.entries()) {
        throwIfAborted(signal, "navigatePath", mutated);
        if (Date.now() >= deadline) throw coded("NAVIGATION_TIMEOUT", "Legacy navigation path exceeded its deadline.");
        await read({ action: "waitFor", ...scope, locator: { text: label }, state: "visible", timeoutMs: remaining() });
        let expanded = false;
        const next = segment.path[position + 1];
        if (next !== undefined) {
          try {
            await read({ action: "assert", ...scope, locator: { text: next }, condition: "visible" });
            expanded = true;
          } catch (error) {
            if (!["STATE_NOT_REACHED", "LOCATOR_NOT_FOUND", "LOCATOR_AMBIGUOUS"].includes(error?.code)) throw error;
          }
        }
        const step = { action: "click", ...scope, locator: { text: label } };
        const described = await probePersonalLegacyTarget(input, chromeTabId, step, true, Date.now(), signal, mutated);
        const target = described.observed.target;
        const safeQuery = target.formMethod === "get" &&
          /^(pesquisar|filtrar|consultar|exibir)$/iu.test(target.label);
        if (target.submitLike && !safeQuery && input.authorized !== true) {
          throw coded("ACTION_BLOCKED_BY_POLICY", "Legacy path level " + level +
            " is a form submit control; use browser_frame_sequence so the submit can be confirmed.");
        }
        if (!expanded) {
          mutated = true;
          await runPersonalLegacyMutation(input, chromeTabId, level, step, target, deadline, signal, true);
        }
        resolved.push({ level, label,
          ref: "lpath_" + personalLegacySignature([framePath, level, label, target.role]),
          selector: (target.role + ":text=" + label).slice(0, 2000),
          strategy: expanded ? "already-expanded" : "chrome-frame-native-input",
          ...(segmented ? { segment: segmentIndex } : {}), framePath });
        level += 1;
      }
      if (segment.targetFramePath?.length) {
        await read({ action: "waitFor", framePath: segment.targetFramePath, state: "ready", timeoutMs: remaining() });
      }
      if (segment.waitFor) {
        const { timeoutMs, ...wait } = segment.waitFor;
        await read({ action: "waitFor", framePath: segment.targetFramePath || framePath, ...wait,
          timeoutMs: Math.min(timeoutMs ?? 10000, remaining()) });
      }
      segmentResults.push({ index: segmentIndex, framePath, path: segment.path,
        ...(segment.targetFramePath ? { targetFramePath: segment.targetFramePath } : {}),
        destinationReady: true,
        telemetry: { totalMs: Math.max(0, performance.now() - segmentStarted) } });
    }
    let checkpoint;
    if (input.checkpoint) {
      const checkpointStarted = performance.now();
      const observed = await read(input.checkpoint);
      checkpoint = { step: observed.steps[0],
        telemetry: { totalMs: Math.max(0, performance.now() - checkpointStarted) } };
    }
    return { tabId: input.tabId, completed: true, path: input.path, resolved, destinationReady: true,
      ...(segmented ? { segments: segmentResults } : {}),
      cache: { hit: false, revalidated: false, invalidated: false },
      ...(checkpoint ? { checkpoint } : {}),
      telemetry: { totalMs: Math.max(0, performance.now() - started),
        strategy: "chrome-frame-native-input", retries: 0 } };
  } catch (error) {
    if (!mutated || !error?.code) throw error;
    throw coded(error.code, error.message + " Completed path levels: [" +
      resolved.map((item) => item.level).join(",") + "].");
  }
}

async function sequence(input, signal, timing) {
  const results = [];
  for (let index = 0; index < input.steps.length; index += 1) {
    throwIfAborted(signal, "sequence", true);
    const step = input.steps[index];
    const started = performance.now();
    let value;
    if (step.action === "navigate") value = await navigate({ tabId: input.tabId, url: step.url }, signal);
    else if (step.action === "click") value = await click({ tabId: input.tabId, ref: step.ref, guard: step.guard, button: step.button, clickCount: step.clickCount, modifiers: step.modifiers }, signal);
    else if (step.action === "fill") value = await fill({ tabId: input.tabId, ref: step.ref, value: step.value, guard: step.guard }, signal);
    else if (step.action === "hover") value = await hover({ tabId: input.tabId, ref: step.ref, x: step.x, y: step.y, guard: step.guard }, signal);
    else if (step.action === "scroll") value = await scroll({ tabId: input.tabId, direction: step.direction, amount: step.amount, ref: step.ref, guard: step.guard }, signal);
    else if (step.action === "drag") value = await drag({ tabId: input.tabId, from: step.from, to: step.to, steps: step.steps, fromGuard: step.fromGuard, toGuard: step.toGuard }, signal);
    else if (step.action === "formInput") value = await formInput({ tabId: input.tabId, ref: step.ref, value: step.value, guard: step.guard }, signal);
    else if (step.action === "type") value = await typeText({ tabId: input.tabId, text: step.text, slowly: step.slowly, submit: step.submit, guard: step.guard }, signal);
    else if (step.action === "press") value = await press({ tabId: input.tabId, key: step.key, repeat: step.repeat, guard: step.guard }, signal);
    else if (step.action === "wait") value = await wait({ tabId: input.tabId, timeoutMs: step.timeoutMs, text: step.text, ref: step.ref }, signal);
    else if (step.action === "extract") value = await extract({ tabId: input.tabId, ref: step.ref, selector: step.selector, format: step.format }, signal);
    results.push({
      index,
      action: step.action,
      completed: true,
      durationMs: Math.max(0, performance.now() - started),
      ...(step.action === "extract" ? { value: value.value } : {}),
      ...(value?.unverified === true ? { unverified: true } : {}),
    });
  }
  const response = { tabId: input.tabId, completed: true, steps: results,
    ...(results.some((step) => step.unverified) ? { unverified: true } : {}),
    actionSummary: results.map((r) => ({ index: r.index, action: r.action, durationMs: r.durationMs })),
  };
  if (input.finalSnapshot) {
    const started = performance.now();
    await settlePersonalDom(input.tabId, signal);
    try { response.snapshot = await snapshot({ tabId: input.tabId }, signal); }
    finally { if (timing) timing.snapshotMs += performance.now() - started; }
  }
  return response;
}

async function readPersonalConsole(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "console", false);
  if (!chrome.debugger?.onEvent?.addListener || !chrome.debugger?.onEvent?.removeListener) {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger console events are unavailable.");
  }
  const pattern = input.pattern;
  if (pattern !== undefined && (typeof pattern !== "string" || pattern.length > 500 || /[\\r\\n\\0]/u.test(pattern))) {
    throw coded("INVALID_ARGUMENT", "Invalid console pattern.");
  }
  let filter;
  try {
    filter = pattern ? new RegExp(pattern, "u") : undefined;
  } catch {
    throw coded("INVALID_ARGUMENT", "Console regex is not valid.");
  }
  const limit = input.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw coded("INVALID_ARGUMENT", "Console message limit must be between 1 and 1000.");
  }
  const tabKey = String(chromeTabId);
  const history = await loadPersonalConsoleHistory(tabKey);
  try {
    await collectPersonalConsole(chromeTabId, history, signal);
  } catch (error) {
    if (signal?.aborted) throw cancellationError("console", signal, false);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger console capture is unavailable or occupied.");
  }
  const threshold = input.onlyErrors ? "error" : input.level;
  const severities = { error: 0, warning: 1, info: 2, debug: 3 };
  const output = history.entries.map((entry) => entry.line).filter((line) => {
    const level = line.slice(1, line.indexOf("]"));
    return (!threshold || (severities[level] ?? 3) <= severities[threshold]) &&
      (!filter || filter.test(line));
  });
  const text = output.slice(0, limit).join("\\n").slice(0, 120000);
  const result = {
    tabId: input.tabId, text,
    truncated: history.truncated || output.length > limit || output.join("\\n").length > 120000,
    collectedAt: new Date().toISOString(),
  };
  if (input.clear === true) await clearPersonalConsoleHistory(tabKey);
  else await savePersonalConsoleHistory(tabKey, history);
  return result;
}

const PERSONAL_CONSOLE_STORAGE_PREFIX = "mcpV3PersonalConsole:";
const PERSONAL_CONSOLE_MAX_ENTRIES = 500;

// Console history outlives service worker restarts (session storage, never
// disk) and navigations collected before MCP navigates the owned tab.
async function loadPersonalConsoleHistory(tabKey) {
  const cached = personalConsoleEntries.get(tabKey);
  if (cached) return cached;
  const storageKey = PERSONAL_CONSOLE_STORAGE_PREFIX + tabKey;
  const stored = await chrome.storage?.session?.get(storageKey).then((value) => value?.[storageKey], () => undefined);
  const entries = Array.isArray(stored?.entries)
    ? stored.entries.filter((entry) => typeof entry?.key === "string" && typeof entry?.line === "string")
      .slice(-PERSONAL_CONSOLE_MAX_ENTRIES)
    : [];
  const history = { entries, truncated: stored?.truncated === true };
  personalConsoleEntries.set(tabKey, history);
  return history;
}

async function savePersonalConsoleHistory(tabKey, history) {
  await chrome.storage?.session?.set({
    [PERSONAL_CONSOLE_STORAGE_PREFIX + tabKey]: { entries: history.entries, truncated: history.truncated },
  }).catch(() => undefined);
}

async function clearPersonalConsoleHistory(tabKey) {
  personalConsoleEntries.delete(tabKey);
  await chrome.storage?.session?.remove(PERSONAL_CONSOLE_STORAGE_PREFIX + tabKey).catch(() => undefined);
}

async function hasPersonalConsoleHistory(tabKey) {
  if (personalConsoleEntries.has(tabKey)) return true;
  const storageKey = PERSONAL_CONSOLE_STORAGE_PREFIX + tabKey;
  const stored = await chrome.storage?.session?.get(storageKey).then((value) => value?.[storageKey], () => undefined);
  return Boolean(stored);
}

// Collects the current document's console before MCP navigates a tab whose
// console was read earlier; failures never block the navigation itself.
async function preservePersonalConsole(chromeTabId, signal) {
  const tabKey = String(chromeTabId);
  if (!chrome.debugger?.onEvent?.addListener || !(await hasPersonalConsoleHistory(tabKey))) return;
  try {
    const history = await loadPersonalConsoleHistory(tabKey);
    await collectPersonalConsole(chromeTabId, history, signal);
    await savePersonalConsoleHistory(tabKey, history);
  } catch {
    // Best effort: an occupied debugger only loses the old document's lines.
  }
}

// Chrome replays the current document's stored console on Runtime/Log.enable;
// the original timestamps make repeated reads idempotent.
async function collectPersonalConsole(chromeTabId, history, signal) {
  const seen = new Set(history.entries.map((entry) => entry.key));
  let attached = false;
  const listener = (source, method, params) => {
    if (source?.tabId !== chromeTabId) return;
    let level;
    let message;
    let timestamp;
    if (method === "Runtime.consoleAPICalled") {
      const type = params?.type;
      level = type === "error" || type === "assert" ? "error" :
        type === "warning" || type === "warn" ? "warning" :
        type === "debug" || type === "verbose" ? "debug" : "info";
      const values = Array.isArray(params?.args) ? params.args.slice(0, 12) : [];
      message = values.map((entry) => {
        if (entry?.value === null) return "null";
        if (typeof entry?.value === "string") return entry.value.slice(0, 1800);
        if (typeof entry?.value === "number" || typeof entry?.value === "boolean") return String(entry.value);
        return String(entry?.description ?? "[object]").slice(0, 1800);
      }).join(" ");
      timestamp = params?.timestamp;
    } else if (method === "Runtime.exceptionThrown") {
      level = "error";
      message = String(params?.exceptionDetails?.text ?? "Script exception");
      timestamp = params?.timestamp;
    } else if (method === "Log.entryAdded") {
      const entry = params?.entry;
      level = entry?.level === "error" ? "error" : entry?.level === "warning" ? "warning" :
        entry?.level === "verbose" ? "debug" : "info";
      message = String(entry?.text ?? "");
      timestamp = entry?.timestamp;
    } else return;
    const line = "[" + level + "] " + sanitizePersonalDiagnosticText(message.slice(0, 3000));
    const key = method + "|" + (Number.isFinite(timestamp) ? timestamp : "") + "|" + line;
    if (Number.isFinite(timestamp) && seen.has(key)) return;
    seen.add(key);
    if (history.entries.length >= PERSONAL_CONSOLE_MAX_ENTRIES) {
      history.entries.shift();
      history.truncated = true;
    }
    history.entries.push({ key, line });
  };
  try {
    chrome.debugger.onEvent.addListener(listener);
    const target = { tabId: chromeTabId };
    attached = await attachGuardedDebugger(target);
    await sendScopedPersonalCommand(target, "Runtime.enable");
    await sendScopedPersonalCommand(target, "Log.enable");
    await new Promise((resolve) => setTimeout(resolve, 120));
    throwIfAborted(signal, "console", false);
    personalConsoleEntries.set(String(chromeTabId), history);
  } finally {
    chrome.debugger.onEvent.removeListener(listener);
    // A debugger that stays attached replays the page's console on the next
    // enable only after a disable.
    if (!attached) {
      await sendScopedPersonalCommand({ tabId: chromeTabId }, "Runtime.disable").catch(() => undefined);
      await sendScopedPersonalCommand({ tabId: chromeTabId }, "Log.disable").catch(() => undefined);
    }
    await detachGuardedDebugger({ tabId: chromeTabId }, attached).catch(() => undefined);
  }
}

function safeNetworkUrl(raw) {
  try {
    const url = new URL(String(raw));
    if (url.protocol !== "https:" && url.protocol !== "http:") return "[unsupported URL]";
    return (url.origin + url.pathname).slice(0, 1500);
  } catch {
    return "[invalid URL]";
  }
}

function safeNetworkHeaders(raw) {
  const sanitized = {};
  if (!raw || typeof raw !== "object") return sanitized;
  for (const [key, value] of Object.entries(raw).slice(0, 100)) {
    const name = String(key).slice(0, 90);
    if (!/^[A-Za-z0-9-]+$/u.test(name)) continue;
    if (/^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|sec-websocket-protocol)$/iu.test(name) ||
        /(?:token|secret|key|password|credential|session|auth)/iu.test(name)) {
      sanitized[name] = "[redacted]";
    } else {
      sanitized[name] = sanitizePersonalDiagnosticText(String(value).slice(0, 1200));
    }
  }
  return sanitized;
}

function safeNetworkBody(raw, mime, base64Encoded) {
  const contentType = String(mime ?? "").toLowerCase();
  if (!/^(?:text\\/|application\\/(?:json|(?:[\\w.-]+\\+)?json|xml|(?:[\\w.-]+\\+)?xml|javascript|x-www-form-urlencoded))/u.test(contentType)) {
    return "[binary response omitted]";
  }
  let text = String(raw ?? "");
  if (base64Encoded) {
    if (text.length > 350000 || typeof atob !== "function") return "[response exceeds decoding limit]";
    try {
      const decoded = atob(text);
      const bytes = Uint8Array.from(decoded, (c) => c.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return "[response decode unavailable]";
    }
  }
  if (text.length > 256 * 1024) text = text.slice(0, 256 * 1024) + "[truncated]";
  return sanitizePersonalDiagnosticText(text, 256 * 1024).slice(0, 256 * 1024);
}

async function startPersonalNetworkCapture(chromeTabId, input) {
  const key = String(chromeTabId);
  if (personalNetworkCaptures.has(key)) {
    throw coded("INVALID_ARGUMENT", "Network capture already running on this tab. Read it or stop before restarting.");
  }
  const state = {
    entries: [], totalBytes: 0, truncated: false, pending: new Set(),
    captureHeaders: input.captureHeaders === true,
    captureBodies: input.captureBodies === true,
    active: true, listener: undefined,
  };
  const listener = (source, method, params) => {
    if (source?.tabId !== chromeTabId || !state.active) return;
    const id = String(params?.requestId ?? "").slice(0, 128);
    if (!id) return;
    let entry = state.entries.find((item) => item.id === id);
    if (method === "Network.requestWillBeSent") {
      if (!params?.request?.url) return;
      if (state.entries.length >= 256) {
        state.entries.shift();
        state.truncated = true;
      }
      entry = {
        id, method: String(params.request.method ?? "GET").slice(0, 16),
        url: safeNetworkUrl(params.request.url),
        resourceType: String(params.type ?? "Other").slice(0, 30),
        status: "pending", at: new Date().toISOString(), mime: "",
      };
      if (state.captureHeaders) entry.requestHeaders = safeNetworkHeaders(params.request.headers);
      if (state.captureBodies && params.request.postData !== undefined) {
        entry.requestBody = safeNetworkBody(params.request.postData,
          params.request.headers?.["Content-Type"] ?? params.request.headers?.["content-type"] ?? "text/plain", false);
      }
      const recordBytes = JSON.stringify(entry).length;
      if (state.totalBytes + recordBytes > 8 * 1024 * 1024) {
        state.truncated = true;
        return;
      }
      state.totalBytes += recordBytes;
      state.entries.push(entry);
    } else if (entry && method === "Network.responseReceived") {
      const status = Number(params?.response?.status);
      entry.status = Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : "unknown";
      entry.mime = String(params?.response?.mimeType ?? "").toLowerCase().slice(0, 150);
      if (state.captureHeaders) {
        const safe = safeNetworkHeaders(params.response.headers);
        const size = JSON.stringify(safe).length;
        if (state.totalBytes + size <= 8 * 1024 * 1024) {
          entry.responseHeaders = safe;
          state.totalBytes += size;
        } else {
          state.truncated = true;
        }
      }
    } else if (entry && method === "Network.loadingFailed") {
      entry.status = "failed";
    } else if (entry && method === "Network.loadingFinished" && state.captureBodies && state.totalBytes < 8 * 1024 * 1024) {
      if (!/^(?:text\\/|application\\/(?:json|(?:[\\w.-]+\\+)?json|xml|(?:[\\w.-]+\\+)?xml|javascript|x-www-form-urlencoded))/u.test(entry.mime)) {
        entry.responseBody = "[binary response omitted]";
        return;
      }
      const target = { tabId: chromeTabId };
      const record = entry;
      const pending = sendScopedPersonalCommand(target, "Network.getResponseBody", { requestId: id })
        .then((result) => {
          if (!result || typeof result.body !== "string") return;
          if (result.body.length > 400000) {
            record.responseBody = "[response exceeds size limit]";
            state.truncated = true;
            return;
          }
          const body = safeNetworkBody(result.body, record.mime, result.base64Encoded === true);
          const len = body.length;
          if (state.totalBytes + len > 8 * 1024 * 1024) {
            record.responseBody = "[capture quota exceeded]";
            state.truncated = true;
            return;
          }
          state.totalBytes += len;
          record.responseBody = body;
        }).catch(() => {
          record.responseBody = "[response unavailable]";
        }).finally(() => state.pending.delete(pending));
      state.pending.add(pending);
    }
  };
  state.listener = listener;
  state.borrowers = 0;
  let attached = false;
  try {
    chrome.debugger.onEvent.addListener(listener);
    attached = await attachGuardedDebugger({ tabId: chromeTabId });
    await sendScopedPersonalCommand({ tabId: chromeTabId }, "Network.enable", {
      maxTotalBufferSize: 8 * 1024 * 1024, maxResourceBufferSize: 256 * 1024,
    });
    state.attached = attached;
    personalNetworkCaptures.set(key, state);
    globalThis.__mcpV3PersonalNetworkCaptures = personalNetworkCaptures;
  } catch (error) {
    state.active = false;
    chrome.debugger.onEvent.removeListener(listener);
    await detachGuardedDebugger({ tabId: chromeTabId }, attached).catch(() => undefined);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable for network capture.");
  }
}

async function stopPersonalNetworkCapture(chromeTabId) {
  const key = String(chromeTabId);
  const state = personalNetworkCaptures.get(key);
  if (!state) return;
  if ((state.borrowers ?? 0) > 0) throw coded("EXECUTION_STATE_INVALID", "Network capture is still in use by a browser interaction.");
  personalNetworkCaptures.delete(key);
  state.active = false;
  chrome.debugger.onEvent.removeListener(state.listener);
  await Promise.allSettled([...state.pending]);
  personalNetworkEntries.set(key, { entries: state.entries, truncated: state.truncated });
  if (state.attached !== true) {
    await sendScopedPersonalCommand({ tabId: chromeTabId }, "Network.disable").catch(() => undefined);
  }
  await detachGuardedDebugger({ tabId: chromeTabId }, state.attached === true).catch(() => undefined);
}

async function readPersonalNetwork(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "networkList", false);
  const key = String(chromeTabId);
  const capture = input.capture ?? "read";
  if (capture === "start") {
    await startPersonalNetworkCapture(chromeTabId, input);
  } else if (capture === "stop") {
    await stopPersonalNetworkCapture(chromeTabId);
  } else if (!personalNetworkCaptures.has(key) && !personalNetworkEntries.has(key)) {
    await startPersonalNetworkCapture(chromeTabId, input);
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      await stopPersonalNetworkCapture(chromeTabId);
    }
  }
  throwIfAborted(signal, "networkList", false);
  const state = personalNetworkCaptures.get(key) ?? personalNetworkEntries.get(key) ?? { entries: [], truncated: false };
  let expression;
  try {
    const filter = input.filter;
    if (filter !== undefined && (typeof filter !== "string" || filter.length > 500 || filter.includes(String.fromCharCode(10)) ||
      filter.includes(String.fromCharCode(13)) || filter.includes(String.fromCharCode(0)))) {
      throw coded("INVALID_ARGUMENT", "Invalid network filter.");
    }
    expression = filter ? new RegExp(filter, "u") : undefined;
  } catch (error) {
    if (error?.code) throw error;
    throw coded("INVALID_ARGUMENT", "Invalid network regular expression.");
  }
  const lines = [];
  for (const [index, entry] of state.entries.entries()) {
    if (!input.includeStatic && ["Image", "Font", "Stylesheet", "Media"].includes(entry.resourceType)) continue;
    if (expression && !expression.test(entry.url)) continue;
    lines.push(String(index + 1) + ". " + entry.method + " " + entry.url + " " + entry.status);
  }
  const full = lines.join(String.fromCharCode(10));
  const result = {
    tabId: input.tabId, text: sanitizePersonalDiagnosticText(full.slice(0, 120000), 120000),
    truncated: state.truncated || full.length > 120000,
    collectedAt: new Date().toISOString(),
  };
  if (input.clear === true) {
    await stopPersonalNetworkCapture(chromeTabId);
    personalNetworkEntries.delete(key);
  }
  return result;
}

async function inspectPersonalNetwork(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "networkInspect", false);
  if (!Number.isInteger(input.index) || input.index < 1) {
    throw coded("INVALID_ARGUMENT", "Network index must be positive.");
  }
  const data = personalNetworkCaptures.get(String(chromeTabId)) ?? personalNetworkEntries.get(String(chromeTabId));
  if (input.detail === "response-body" && data?.pending?.size) {
    await Promise.allSettled([...data.pending]);
  }
  const item = data?.entries?.[input.index - 1];
  if (!item) throw coded("INVALID_ARGUMENT", "Network request index was not found.");
  const detail = input.detail ?? "request";
  let value;
  if (detail === "request") value = {
    method: item.method, url: item.url, resourceType: item.resourceType,
    status: item.status, timestamp: item.at,
  };
  else if (detail === "request-headers" || detail === "response-headers") {
    const key = detail === "request-headers" ? "requestHeaders" : "responseHeaders";
    if (!Object.hasOwn(item, key)) {
      throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Headers were not captured. Start network capture with captureHeaders=true.");
    }
    value = item[key];
  } else if (detail === "request-body" || detail === "response-body") {
    const key = detail === "request-body" ? "requestBody" : "responseBody";
    if (!Object.hasOwn(item, key)) {
      throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Body was not captured. Start network capture with captureBodies=true, then retry.");
    }
    value = item[key];
  } else throw coded("INVALID_ARGUMENT", "Unsupported network detail.");
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  return { tabId: input.tabId, text: sanitizePersonalDiagnosticText(raw.slice(0, 256 * 1024), 256 * 1024),
    truncated: raw.length > 256 * 1024, collectedAt: new Date().toISOString() };
}

function safeChromeDownloadName(raw) {
  const pieces = String(raw ?? "download.bin").split("/").pop().split(String.fromCharCode(92));
  const last = pieces[pieces.length - 1] ?? "download.bin";
  const name = [...last].map((character) => character.charCodeAt(0) < 32 ||
    '<>:"/|?*'.includes(character) || character === String.fromCharCode(92)
    ? "_" : character).join("").replace(/[. ]+$/u, "").slice(0, 160);
  return name && name !== "." && name !== ".." ? name : "download.bin";
}

async function downloadPersonalFile(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "download", false);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!input.guard || tab.url !== input.guard.url || Boolean(input.ref) === Boolean(input.url)) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Download must target one URL or snapshot ref on an owned tab.");
  }
  if ((input.url && !chrome.downloads?.download) || !chrome.downloads?.search ||
      !chrome.downloads?.onCreated?.addListener ||
      !chrome.downloads?.onDeterminingFilename?.addListener) {
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome downloads API is not available.");
  }
  if (typeof input.runId !== "string" || !/^[a-f0-9-]{36}$/u.test(input.runId)) {
    throw coded("INVALID_ARGUMENT", "Download requires a one-time private staging identifier.");
  }
  const prefix = "MCP-V3-Staging/" + input.runId + "/";
  const safeName = safeChromeDownloadName(input.url
    ? new URL(input.url).pathname.split("/").pop()
    : "download.bin");
  let downloadId;
  let createdListener;
  let changedListener;
  let filenameListener;
  let cdpListener;
  let chooserTimer;
  let attached = false;
  let success = false;
  const target = { tabId: chromeTabId };
  const awaitingFilename = new Map();
  const createdCandidates = new Map();
  let cdpDownloadUrl;
  const matchesDownload = (item) =>
    Boolean(cdpDownloadUrl && (item?.url === cdpDownloadUrl ||
      item?.finalUrl === cdpDownloadUrl));
  const supplyFilename = (id, item, callback) => {
    const stored = awaitingFilename.get(id);
    if (stored) {
      clearTimeout(stored.timer);
      awaitingFilename.delete(id);
    }
    if (typeof callback === "function") {
      callback({ filename: prefix + safeChromeDownloadName(item.filename || item.url),
        conflictAction: "uniquify" });
    }
  };
  try {
    if (input.url) {
      const url = assertPersonalNavigationTarget(input.url);
      downloadId = await chrome.downloads.download({
        url, filename: prefix + safeName, saveAs: false, conflictAction: "uniquify",
      });
      if (!Number.isInteger(downloadId)) {
        throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome did not start an authorized download.");
      }
    } else {
      if (input.guard.ref !== input.ref || !chrome.debugger?.onEvent?.addListener) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Download requires a fresh guarded ref and tab-scoped CDP.");
      }
      let resolveCreated;
      let rejectCreated;
      const created = new Promise((resolve, reject) => {
        resolveCreated = resolve;
        rejectCreated = reject;
      });
      void created.catch(() => undefined);
      const matchCandidates = () => {
        if (!cdpDownloadUrl || Number.isInteger(downloadId)) return;
        const matches = [...createdCandidates.values()].filter(matchesDownload);
        if (matches.length > 1) {
          rejectCreated(coded("BROWSER_CONFIRMATION_INVALID", "Ambiguous simultaneous download attribution."));
          return;
        }
        if (matches.length !== 1) return;
        const chosen = matches[0];
        downloadId = chosen.id;
        const waiting = awaitingFilename.get(downloadId);
        if (waiting) supplyFilename(downloadId, waiting.item, waiting.suggest);
        resolveCreated(downloadId);
      };
      chooserTimer = setTimeout(() =>
        rejectCreated(coded("EXECUTION_STATE_INVALID", "The guarded link did not start a verifiable owned-tab download.")), 15000);
      cdpListener = (source, method, params) => {
        if (source?.tabId !== chromeTabId ||
            !["Page.downloadWillBegin", "Browser.downloadWillBegin"].includes(method) ||
            typeof params?.url !== "string") return;
        // CDP is attached only to the MCP-owned tab. It is the provenance evidence:
        // downloads.DownloadItem itself does NOT contain a tabId.
        if (cdpDownloadUrl && cdpDownloadUrl !== params.url) {
          rejectCreated(coded("BROWSER_CONFIRMATION_INVALID", "Multiple downloads began from one guarded click."));
          return;
        }
        cdpDownloadUrl = params.url;
        matchCandidates();
      };
      createdListener = (item) => {
        if (!Number.isInteger(item?.id) || typeof item?.url !== "string") return;
        createdCandidates.set(item.id, item);
        if (createdCandidates.size > 20) {
          rejectCreated(coded("EXECUTION_STATE_INVALID", "Too many concurrent browser downloads for safe attribution."));
          return;
        }
        matchCandidates();
      };
      changedListener = (delta) => {
        const candidate = createdCandidates.get(delta?.id);
        if (!candidate) return;
        if (typeof delta?.finalUrl?.current === "string") {
          candidate.finalUrl = delta.finalUrl.current;
          matchCandidates();
        }
      };
      filenameListener = (item, suggest) => {
        if (!Number.isInteger(item?.id)) {
          suggest();
          return;
        }
        if (Number.isInteger(downloadId)) {
          if (item.id === downloadId) {
            supplyFilename(item.id, item, suggest);
          } else {
            suggest();
          }
          return;
        }
        // The filename callback can arrive before the tab-scoped CDP event.
        // Briefly defer, then release unrelated downloads unchanged.
        const timer = setTimeout(() => {
          awaitingFilename.delete(item.id);
          suggest();
        }, 1000);
        awaitingFilename.set(item.id, { item, suggest, timer });
        matchCandidates();
        return true;
      };
      chrome.debugger.onEvent.addListener(cdpListener);
      chrome.downloads.onCreated.addListener(createdListener);
      if (chrome.downloads.onChanged?.addListener) chrome.downloads.onChanged.addListener(changedListener);
      chrome.downloads.onDeterminingFilename.addListener(filenameListener);
      let point;
      if (!input.ref.startsWith("ax-")) {
        const [hit] = await executeOwnedPersonalScript({
          target, func: probeGuardedElement,
          args: [input.ref, input.guard, false],
        });
        point = hit?.result;
        if (!point || point.error) {
          throw coded("BROWSER_CONFIRMATION_INVALID", "Download link changed since the snapshot.");
        }
      }
      attached = await attachGuardedDebugger(target);
      await sendScopedPersonalCommand(target, "Page.enable");
      if (input.ref.startsWith("ax-")) {
        point = await resolveGuardedAxPoint(chromeTabId, input.ref, input.guard, target, false);
      }
      for (const [type, buttons] of [["mouseMoved", 0], ["mousePressed", 1], ["mouseReleased", 0]]) {
        await sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
          type, x: point.x, y: point.y, button: type === "mouseMoved" ? "none" : "left",
          buttons, clickCount: 1,
        });
      }
      downloadId = await created;
    }
    throwIfAborted(signal, "download", true);
    const started = Date.now();
    let download;
    while (Date.now() - started < 45000) {
      const rows = await chrome.downloads.search({ id: downloadId });
      const current = Array.isArray(rows) ? rows[0] : undefined;
      if (current?.state === "interrupted") {
        throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome interrupted the authorized download.");
      }
      if (current?.state === "complete" && typeof current.filename === "string") {
        if (current.danger && !["safe", "accepted", "allowlistedByPolicy", "deepScannedSafe"].includes(current.danger)) {
          throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome marked the downloaded file as unsafe.");
        }
        download = current;
        break;
      }
      throwIfAborted(signal, "download", true);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!download) {
      throw coded("EXECUTION_STATE_INVALID", "Download did not finish within 45 seconds.");
    }
    const filename = String(download.filename);
    const normalized = filename.replaceAll(String.fromCharCode(92), "/");
    if (!normalized.includes("/" + prefix) && !normalized.endsWith(prefix + safeName)) {
      throw coded("BROWSER_CONFIRMATION_INVALID", "Chrome did not save the download inside private staging.");
    }
    const result = { tabId: input.tabId, path: filename,
      suggestedFilename: safeChromeDownloadName(filename),
      ...(Number.isSafeInteger(download.fileSize) && download.fileSize >= 0
        ? { sizeBytes: download.fileSize } : {}),
    };
    success = true;
    return result;
  } catch (error) {
    if (signal?.aborted) throw cancellationError("download", signal, true);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome could not download the guarded resource.");
  } finally {
    if (chooserTimer) clearTimeout(chooserTimer);
    if (createdListener) chrome.downloads.onCreated.removeListener(createdListener);
    if (changedListener) chrome.downloads.onChanged?.removeListener(changedListener);
    if (filenameListener) chrome.downloads.onDeterminingFilename.removeListener(filenameListener);
    if (cdpListener) chrome.debugger.onEvent.removeListener(cdpListener);
    for (const pending of awaitingFilename.values()) {
      clearTimeout(pending.timer);
      pending.suggest();
    }
    awaitingFilename.clear();
    await detachGuardedDebugger(target, attached).catch(() => undefined);
    if (!success && Number.isInteger(downloadId)) {
      await chrome.downloads.cancel(downloadId).catch(() => undefined);
    }
  }
}

async function uploadPersonalFiles(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "upload", false);
  const tab = await chrome.tabs.get(chromeTabId);
  if (!input.guard || tab.url !== input.guard.url) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Upload must be bound to the inspected owned tab and URL.");
  }
  if (!Array.isArray(input.files) || input.files.length < 1 || input.files.length > 10 ||
      input.files.some((item) => !item || typeof item.path !== "string" ||
        item.path.length > 4096 || item.path.length < 4 ||
        typeof item.name !== "string" || item.name.length < 1 || item.name.length > 255)) {
    throw coded("INVALID_ARGUMENT", "Upload requires private staged file paths from the trusted companion.");
  }
  const totalBytes = Number(input.totalBytes);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > 60 * 1024 * 1024) {
    throw coded("LIMIT_EXCEEDED", "Upload exceeds the aggregate file size budget.");
  }
  if (input.dropRef && (input.inputRef || input.triggerRef || input.selector)) {
    throw coded("INVALID_ARGUMENT", "A drop zone upload cannot also target a file input.");
  }
  if (input.inputRef && input.guard.ref !== input.inputRef ||
      input.triggerRef && input.guard.ref !== input.triggerRef ||
      input.dropRef && input.guard.ref !== input.dropRef ||
      !input.inputRef && !input.triggerRef && !input.selector && !input.dropRef) {
    throw coded("BROWSER_CONFIRMATION_INVALID", "Upload target guard does not match the authorized element.");
  }
  const target = { tabId: chromeTabId };
  let attached = false;
  let chooserListener;
  let chooserIntercepted = false;
  try {
    attached = await attachGuardedDebugger(target);
    await sendScopedPersonalCommand(target, "DOM.enable");
    const verifiedFileNode = async (options) => {
      const described = await sendScopedPersonalCommand(target, "DOM.describeNode", options);
      const node = described?.node;
      if (!node || String(node.nodeName ?? "").toUpperCase() !== "INPUT") {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Selected upload target is not a file input.");
      }
      const attrs = Array.isArray(node.attributes) ? node.attributes : [];
      const typeAt = attrs.findIndex((value, index) => index % 2 === 0 && value === "type");
      if (typeAt < 0 || String(attrs[typeAt + 1] ?? "").toLowerCase() !== "file") {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Selected upload input changed type.");
      }
      return options;
    };
    if (input.dropRef) {
      // Trusted CDP drag events carry the staged files onto the confirmed drop
      // zone; the page never receives a synthetic DataTransfer.
      let point;
      if (input.dropRef.startsWith("ax-")) {
        point = await resolveGuardedAxPoint(chromeTabId, input.dropRef, input.guard, target, false);
      } else {
        const [hit] = await executeOwnedPersonalScript({
          target: { tabId: chromeTabId }, func: probeGuardedElement,
          args: [input.dropRef, input.guard, false, null, null],
        });
        point = hit?.result;
        if (!point || point.error) {
          throw coded("BROWSER_CONFIRMATION_INVALID", "Drop zone is stale or obscured.");
        }
      }
      const data = { items: [], files: input.files.map((item) => item.path), dragOperationsMask: 19 };
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        throwIfAborted(signal, "upload", type === "drop");
        await sendScopedPersonalCommand(target, "Input.dispatchDragEvent", {
          type, x: point.x, y: point.y, data,
        });
      }
      throwIfAborted(signal, "upload", true);
      return { tabId: input.tabId, completed: true, fileCount: input.files.length, totalBytes };
    }
    let node;
    if (input.triggerRef) {
      // CDP intercepts the page's real file chooser; no synthetic file input events.
      await sendScopedPersonalCommand(target, "Page.enable");
      await sendScopedPersonalCommand(target, "Page.setInterceptFileChooserDialog", { enabled: true });
      chooserIntercepted = true;
      let resolveChooser;
      const chooser = new Promise((resolve, reject) => {
        resolveChooser = resolve;
        const timer = setTimeout(() => reject(coded("EXECUTION_STATE_INVALID", "No file chooser appeared on the authorized tab.")), 10000);
        chooserListener = (source, method, params) => {
          if (source?.tabId !== chromeTabId || method !== "Page.fileChooserOpened") return;
          clearTimeout(timer);
          if (!Number.isInteger(params?.backendNodeId)) {
            reject(coded("BROWSER_CONFIRMATION_INVALID", "Chrome file chooser did not identify a file input."));
          } else resolve(params.backendNodeId);
        };
        chrome.debugger.onEvent.addListener(chooserListener);
      });
      void chooser.catch(() => undefined);
      // Dispatch trusted CDP mouse events while retaining this tab's debugger session.
      let point;
      if (input.triggerRef.startsWith("ax-")) {
        point = await resolveGuardedAxPoint(chromeTabId, input.triggerRef, input.guard, target, false);
      } else {
        const [hit] = await executeOwnedPersonalScript({
          target: { tabId: chromeTabId }, func: probeGuardedElement,
          args: [input.triggerRef, input.guard, false],
        });
        point = hit?.result;
        if (!point || point.error) {
          throw coded("BROWSER_CONFIRMATION_INVALID", "File chooser trigger is stale or obscured.");
        }
      }
      await sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
        type: "mouseMoved", x: point.x, y: point.y,
      });
      await sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
        type: "mousePressed", x: point.x, y: point.y,
        button: "left", buttons: 1, clickCount: 1,
      });
      await sendScopedPersonalCommand(target, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: point.x, y: point.y,
        button: "left", buttons: 0, clickCount: 1,
      });
      const backendNodeId = await chooser;
      node = await verifiedFileNode({ backendNodeId });
    } else if (input.inputRef && input.inputRef.startsWith("ax-")) {
      const record = axTargetsByTab.get(chromeTabId);
      const bound = record?.targets?.get(input.inputRef);
      if (!bound || record.url !== tab.url) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Upload accessibility ref is stale.");
      }
      node = await verifiedFileNode({ backendNodeId: bound.backendDOMNodeId });
    } else {
      let selector = input.selector;
      let position = 0;
      if (input.inputRef) {
        const [injection] = await executeOwnedPersonalScript({
          target: { tabId: chromeTabId },
          func: (ref) => {
            const element = globalThis.__mcpV3OwnedRefElements?.get(ref);
            if (!element || !element.isConnected || element.tagName !== "INPUT" ||
                element.type !== "file") return null;
            const candidates = [...document.querySelectorAll("input[type=file]")];
            const index = candidates.indexOf(element);
            return index < 0 ? null : index;
          },
          args: [input.inputRef],
        });
        if (!Number.isInteger(injection?.result) || injection.result < 0) {
          throw coded("BROWSER_CONFIRMATION_INVALID", "Upload input ref changed; capture a fresh snapshot.");
        }
        selector = "input[type=file]";
        position = injection.result;
      }
      if (!selector || selector.length > 2000) {
        throw coded("INVALID_ARGUMENT", "A valid upload input selector is required.");
      }
      const document = await sendScopedPersonalCommand(target, "DOM.getDocument", {
        depth: 1, pierce: true,
      });
      const rootId = document?.root?.nodeId;
      if (!Number.isInteger(rootId)) {
        throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome DOM root is unavailable for native upload.");
      }
      const matches = await sendScopedPersonalCommand(target, "DOM.querySelectorAll", {
        nodeId: rootId, selector,
      });
      const ids = matches?.nodeIds;
      if (!Array.isArray(ids) || !Number.isInteger(ids[position]) ||
          (!input.inputRef && ids.length !== 1)) {
        throw coded("BROWSER_CONFIRMATION_INVALID", "Native upload target was not found uniquely.");
      }
      node = await verifiedFileNode({ nodeId: ids[position] });
    }
    throwIfAborted(signal, "upload", false);
    await sendScopedPersonalCommand(target, "DOM.setFileInputFiles", {
      ...node, files: input.files.map((item) => item.path),
    });
    throwIfAborted(signal, "upload", true);
    return { tabId: input.tabId, completed: true, fileCount: input.files.length, totalBytes };
  } catch (error) {
    if (signal?.aborted) throw cancellationError("upload", signal, true);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome native file chooser is unavailable for this owned tab.");
  } finally {
    if (chooserListener) chrome.debugger.onEvent.removeListener(chooserListener);
    if (chooserIntercepted) {
      await sendScopedPersonalCommand(target, "Page.setInterceptFileChooserDialog", {
        enabled: false,
      }).catch(() => undefined);
    }
    await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

async function printPersonalPdf(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "pdf", false);
  const target = { tabId: chromeTabId };
  let attached = false;
  try {
    attached = await attachGuardedDebugger(target);
    await sendScopedPersonalCommand(target, "Page.enable");
    const response = await sendScopedPersonalCommand(target, "Page.printToPDF", {
      printBackground: true,
      preferCSSPageSize: true,
      transferMode: "ReturnAsBase64",
    });
    throwIfAborted(signal, "pdf", false);
    const data = response?.data;
    if (typeof data !== "string" || data.length < 12 ||
        data.length > 17 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
      throw coded("LIMIT_EXCEEDED", "Chrome returned an invalid or oversized PDF payload.");
    }
    const sizeBytes = base64ByteLength(data);
    if (!Number.isFinite(sizeBytes) || sizeBytes > 12 * 1024 * 1024) {
      throw coded("LIMIT_EXCEEDED", "Chrome PDF exceeds the 12 MiB private artifact budget.");
    }
    return { tabId: input.tabId, kind: "pdf", contentBase64: data, sizeBytes,
      createdAt: new Date().toISOString() };
  } catch (error) {
    if (signal?.aborted) throw cancellationError("pdf", signal, false);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome cannot print this MCP-owned tab to PDF.");
  } finally {
    await detachGuardedDebugger(target, attached).catch(() => undefined);
  }
}

// A recording captures the tab about four times a second while it is in front
// and streams each new picture to the bridge as a WebP still; the bridge
// assembles the video. Chrome's screencast can deliver a frame painted before
// the latest change, so every frame here is a fresh capture. A background tab
// adds no frames, and nothing is recorded while the user has the turn in the tab.
const PERSONAL_RECORDING_FRAME_MS = 200;
const personalRecordings = new Map();
globalThis.__mcpV3PersonalRecordings = personalRecordings;

async function startPersonalRecording(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "videoStart", false);
  if (typeof input.recordingId !== "string" || !/^[0-9a-f-]{36}$/u.test(input.recordingId)) {
    throw coded("INVALID_ARGUMENT", "A recording needs the bridge's recording id.");
  }
  const key = String(chromeTabId);
  const current = personalRecordings.get(key);
  if (current) {
    if (current.recordingId === input.recordingId) return { tabId: input.tabId, recordingId: input.recordingId, active: true };
    throw coded("EXECUTION_STATE_INVALID", "This tab is already being recorded.");
  }
  const fixed = Number.isInteger(input.width) && Number.isInteger(input.height) &&
    input.width >= 64 && input.width <= 3840 && input.height >= 64 && input.height <= 2160;
  const state = {
    recordingId: input.recordingId, chromeTabId, attached: false, borrowers: 0,
    width: fixed ? input.width : 0, height: fixed ? input.height : 0, canvas: null,
    timer: undefined, flight: Promise.resolve(), last: "",
  };
  const target = { tabId: chromeTabId };
  try {
    state.attached = await attachGuardedDebugger(target);
    personalRecordings.set(key, state);
    // The page as it is now opens the recording.
    state.flight = capturePersonalRecordingFrame(state);
    await state.flight;
    throwIfAborted(signal, "videoStart", true);
    schedulePersonalRecordingFrame(state);
    return { tabId: input.tabId, recordingId: input.recordingId, active: true };
  } catch (error) {
    endPersonalRecording(state, false);
    await detachGuardedDebugger(target, state.attached).catch(() => undefined);
    if (signal?.aborted) throw cancellationError("videoStart", signal, true);
    if (error?.code) throw error;
    throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome debugger is unavailable for recording this tab.");
  }
}

function schedulePersonalRecordingFrame(state) {
  if (state.stopping) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    if (state.stopping) return;
    state.flight = state.flight.then(() => capturePersonalRecordingFrame(state)).catch(() => undefined)
      .finally(() => schedulePersonalRecordingFrame(state));
  }, PERSONAL_RECORDING_FRAME_MS);
}

async function capturePersonalRecordingFrame(state) {
  if (personalRecordings.get(String(state.chromeTabId)) !== state) return;
  const tab = await chrome.tabs.get(state.chromeTabId).catch(() => undefined);
  if (!tab?.active) return;
  const handoff = await readPersonalHandoff(state.chromeTabId);
  if (handoff && !handoff.done) return;
  const target = { tabId: state.chromeTabId };
  const metrics = await sendScopedPersonalCommand(target, "Page.getLayoutMetrics");
  const view = metrics?.cssVisualViewport ?? metrics?.visualViewport;
  const width = Number(view?.clientWidth);
  const height = Number(view?.clientHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 ||
      width * height > MAX_FULL_PAGE_PIXELS) return;
  // CDP clip temporarily changes the compositor surface even without
  // captureBeyondViewport. Record the native viewport and fit the bitmap below.
  const shot = await Promise.race([
    sendScopedPersonalCommand(target, "Page.captureScreenshot", {
      format: "jpeg", quality: 80, optimizeForSpeed: true,
      fromSurface: true, captureBeyondViewport: false,
    }),
    delay(3000).then(() => undefined),
  ]);
  // An unchanged page captures to the same bytes; the video holds its last frame.
  if (typeof shot?.data !== "string" || shot.data === state.last) return;
  state.last = shot.data;
  // Preserve the existing default CSS-resolution fit, including native DPR.
  await sendPersonalRecordingFrame(state, shot.data, Math.min(1, 1280 / width, 720 / height));
}

async function sendPersonalRecordingFrame(state, jpegBase64, fit) {
  const bitmap = await createImageBitmap(new Blob([personalBase64Bytes(jpegBase64)], { type: "image/jpeg" }));
  try {
    if (bitmap.width * bitmap.height > MAX_FULL_PAGE_PIXELS) return;
    if (!state.canvas) {
      // Every frame keeps the first frame's even size; later frames are letterboxed.
      if (!state.width) {
        const width = Math.round(bitmap.width * fit);
        const height = Math.round(bitmap.height * fit);
        state.width = Math.max(2, width + (width % 2));
        state.height = Math.max(2, height + (height % 2));
      }
      state.canvas = new OffscreenCanvas(state.width, state.height);
    }
    const context = state.canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#000";
    context.fillRect(0, 0, state.width, state.height);
    const scale = Math.min(state.width / bitmap.width, state.height / bitmap.height);
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    context.drawImage(bitmap, Math.floor((state.width - width) / 2), Math.floor((state.height - height) / 2), width, height);
  } finally {
    bitmap.close();
  }
  const blob = await state.canvas.convertToBlob({ type: "image/webp", quality: 0.75 });
  if (personalRecordings.get(String(state.chromeTabId)) !== state) return;
  send({ type: "recording-frame", recordingId: state.recordingId,
    data: personalBytesBase64(new Uint8Array(await blob.arrayBuffer())) });
}

async function stopPersonalRecording(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const key = String(chromeTabId);
  const state = personalRecordings.get(key);
  if (!state || state.recordingId !== input.recordingId) {
    return { tabId: input.tabId, recordingId: String(input.recordingId), active: false };
  }
  if (state.borrowers > 0) {
    throw coded("EXECUTION_STATE_INVALID",
      "The recording shares Chrome's debugger with a viewport, dialog or network capture; end that first.");
  }
  throwIfAborted(signal, "videoStop", false);
  state.stopping = true;
  clearTimeout(state.timer);
  state.timer = undefined;
  await state.flight.catch(() => undefined);
  // The page as it is now closes the recording.
  await capturePersonalRecordingFrame(state).catch(() => undefined);
  endPersonalRecording(state, false);
  await releasePersonalRecordingDebugger(state);
  return { tabId: input.tabId, recordingId: state.recordingId, active: false };
}

function endPersonalRecording(state, notify) {
  const key = String(state.chromeTabId);
  if (personalRecordings.get(key) !== state) return false;
  personalRecordings.delete(key);
  state.stopping = true;
  clearTimeout(state.timer);
  state.timer = undefined;
  if (notify) send({ type: "recording-ended", recordingId: state.recordingId });
  return true;
}

async function releasePersonalRecordingDebugger(state) {
  // A session that borrowed this recording's debugger keeps it attached.
  if (state.attached && state.borrowers > 0) return;
  await detachGuardedDebugger({ tabId: state.chromeTabId }, state.attached).catch(() => undefined);
}

// The bridge no longer wants this recording's frames.
function cancelPersonalRecording(recordingId) {
  for (const state of [...personalRecordings.values()]) {
    if (state.recordingId === recordingId && endPersonalRecording(state, false)) void releasePersonalRecordingDebugger(state);
  }
}

// Without the bridge nobody would receive the frames.
function endAllPersonalRecordings() {
  for (const state of [...personalRecordings.values()]) {
    if (endPersonalRecording(state, false)) void releasePersonalRecordingDebugger(state);
  }
}

function personalBase64Bytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function personalBytesBase64(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 32768) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
  }
  return btoa(binary);
}

// Keep cropping and magnification off the live renderer. Coordinates are
// relative to the captured visual viewport, not the document scroll offset.
async function rasterPersonalScreenshot(data, sourceScale, crop, quality) {
  const bitmap = await createImageBitmap(new Blob([personalBase64Bytes(data)], { type: "image/jpeg" }));
  try {
    if (bitmap.width * bitmap.height > MAX_FULL_PAGE_PIXELS ||
        crop.outputWidth * crop.outputHeight > MAX_FULL_PAGE_PIXELS) {
      throw coded("LIMIT_EXCEEDED", "Screenshot bitmap exceeds the image pixel budget.");
    }
    const canvas = new OffscreenCanvas(crop.outputWidth, crop.outputHeight);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome screenshot bitmap processing is unavailable.");
    // The native surface can include scrollbars excluded from the CSS
    // visual viewport. Map by actual CSS-to-device scale, not bitmap ratios.
    if ((crop.x + crop.width) * sourceScale > bitmap.width + 1 ||
        (crop.y + crop.height) * sourceScale > bitmap.height + 1) {
      throw coded("STATE_NOT_REACHED", "Chrome screenshot geometry changed during capture. Observe the viewport before retrying.");
    }
    context.drawImage(bitmap, crop.x * sourceScale, crop.y * sourceScale,
      crop.width * sourceScale, crop.height * sourceScale, 0, 0, crop.outputWidth, crop.outputHeight);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 });
    return personalBytesBase64(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    bitmap.close();
  }
}

const cloudViewerDocuments=new Map();
async function cloudViewerWitness(chromeTabId) {
  if (!CLOUD_MODE || !cloudLive(chromeTabId)) return null;
  try {
    const member=cloudLive(chromeTabId);
    const before=await chrome.tabs.get(chromeTabId);
    const frame=await chrome.webNavigation.getFrame({tabId:chromeTabId,frameId:0});
    if (!frame || typeof frame.documentId!=="string" || frame.url!==before.url ||
        !Number.isSafeInteger(before.groupId) || before.groupId<0 || cloudPublicOrigin(frame.url)!==member.origin) return null;
    const frames=await chrome.webNavigation.getAllFrames({tabId:chromeTabId});
    if(!Array.isArray(frames) || frames.length<1 || frames.length>32 || frames.some(item=>
      !Number.isSafeInteger(item.frameId) || typeof item.documentId!=="string" || cloudPublicOrigin(item.url)!==member.origin) ||
      !frames.some(item=>item.frameId===0 && item.documentId===frame.documentId))return null;
    const results=await chrome.scripting.executeScript({target:{tabId:chromeTabId,allFrames:true},func:()=>{
      // Fixed observation only. Never publish a frame during visible credential,
      // one-time-code or file-selection controls.
      if (!document.body || document.fullscreenElement || document.pointerLockElement) return false;
      return !Array.from(document.querySelectorAll("input[type=password],input[type=file],input[autocomplete~=one-time-code]"))
        .some(field=>field.getClientRects().length>0 && getComputedStyle(field).visibility==="visible");
    }});
    if (results?.length!==frames.length || !frames.every(item=>results.some(result=>result.frameId===item.frameId && result.documentId===item.documentId && result.result===true))) return null;
    const after=await chrome.webNavigation.getFrame({tabId:chromeTabId,frameId:0});
    const afterFrames=await chrome.webNavigation.getAllFrames({tabId:chromeTabId});
    if(!Array.isArray(afterFrames)||afterFrames.length!==frames.length||!frames.every(item=>afterFrames.some(other=>
      other.frameId===item.frameId&&other.documentId===item.documentId&&other.url===item.url)))return null;
    return after?.documentId===frame.documentId && after.url===frame.url && cloudLive(chromeTabId)===member
      ? {member,documentId:frame.documentId,url:frame.url,groupId:before.groupId,
          framesKey:JSON.stringify(frames.map(f=>[f.frameId,f.documentId,f.url]).sort((x,y)=>x[0]-y[0]))} : null;
  } catch {return null;}
}
function sameCloudViewerWitness(a,b) {
  return !!a && !!b && a.member===b.member && a.documentId===b.documentId &&
    a.url===b.url && a.groupId===b.groupId && a.framesKey===b.framesKey;
}
async function assertCloudDisplayedFrame(input,chromeTabId) {
  if(!CLOUD_MODE || input.__cloudViewerFrameDigest===undefined)return;
  const digest=input.__cloudViewerFrameDigest,eventId=input.__cloudViewerEventId;
  const prior=typeof digest==="string" && /^[a-f0-9]{64}$/u.test(digest)?cloudViewerDocuments.get(digest):undefined;
  if(!prior || typeof eventId!=="string" || Date.now()-prior.at>5000 ||
      (prior.eventId && prior.eventId!==eventId) || !sameCloudViewerWitness(prior.witness,await cloudViewerWitness(chromeTabId)))
    throw coded("BROWSER_CONFIRMATION_INVALID","Displayed cloud frame is no longer the current native document. No input was dispatched.");
  prior.eventId=eventId;
}
async function screenshot(input, signal, reportPhase) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const metadata = await requireOwnedMetadata(chromeTabId);
  const viewerFrame=CLOUD_MODE && input.__cloudViewerFrame===true;
  const viewerWitness=viewerFrame?await cloudViewerWitness(chromeTabId):undefined;
  if(viewerFrame && !viewerWitness) throw coded("ACTION_BLOCKED_BY_POLICY","Cloud viewer is unavailable during protected or changing content.");
  throwIfAborted(signal, "screenshot", false);
  const localGrant = metadata?.localHtmlGrant;
  let localNavigated = false;
  const observeLocalNavigation = (event) => {
    if (event.tabId === chromeTabId && event.frameId === 0) localNavigated = true;
  };
  if (localGrant) chrome.webNavigation.onCommitted.addListener(observeLocalNavigation);
  const target = { tabId: chromeTabId };
  const key = String(chromeTabId);
  let attached = false;
  let held;
  let interrupted;
  let screencastStarted = false;
  let screencastUncertain = false;
  let screencastListener;
  let captureCompleted = false;
  // Screenshot CDP commands are observational. Do not keep the tab queue
  // waiting forever for a renderer reply after their deadline/cancellation.
  async function command(method, params, timeoutMs = 12000, cleanup = false) {
    if (!cleanup) throwIfAborted(signal, "screenshot", false);
    let timer;
    let onAbort;
    const pending = sendScopedPersonalCommand(target, method, params);
    const markInterrupted = () => {
      interrupted = interrupted ? Promise.allSettled([interrupted, pending]) : pending;
    };
    try {
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => {
          markInterrupted();
          reject(coded("BROWSER_WORKER_TIMEOUT", "Screenshot CDP command timed out: " + method));
        }, timeoutMs);
        if (!cleanup) {
          onAbort = () => {
            markInterrupted();
            reject(cancellationError("screenshot", signal, false));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) onAbort();
        }
      });
      return await Promise.race([limit, pending]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
  try {
    if (input.zoom !== undefined && !input.region) {
      throw coded("INVALID_ARGUMENT", "Zoom magnifies a clipped region; provide region.");
    }
    reportPhase?.("debugger-attach");
    attached = await attachGuardedDebugger(target);
    held = globalThis.__mcpV3PersonalTaskDebuggers?.get(key);
    throwIfAborted(signal, "screenshot", false);
    reportPhase?.("cdp-enable");
    await command("Page.enable");
    throwIfAborted(signal, "screenshot", false);
    reportPhase?.("cdp-dpr");
    const device = await command("Runtime.evaluate", {
      expression: "window.devicePixelRatio", returnByValue: true,
    });
    const dpr = device?.result?.value;
    if (typeof dpr !== "number" || !Number.isFinite(dpr) || dpr < 0.5 || dpr > 4) {
      throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome returned an invalid device scale.");
    }
    // Preserve the CSS/device output contract without changing the surface
    // for any capture that fits the current viewport.
    const outputScale = input.scale === "device" ? dpr : 1;
    reportPhase?.("cdp-layout");
    const metrics = await command("Page.getLayoutMetrics");
    const view = metrics?.cssVisualViewport ?? metrics?.visualViewport;
    if (!Number.isFinite(view?.clientWidth) || !Number.isFinite(view?.clientHeight) ||
        view.clientWidth < 1 || view.clientHeight < 1) {
      throw coded("STATE_NOT_REACHED", "Chrome screenshot viewport is not ready. For an MCP-owned tab, use browser_viewport preset=window to recover its surface.");
    }
    let clip;
    let raster;
    if (input.region) {
      if (input.fullPage === true) {
        throw coded("INVALID_ARGUMENT", "Region screenshot cannot also be full page.");
      }
      const box = input.region;
      throwIfAborted(signal, "screenshot", false);
      const { x, y, width, height } = box;
      if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 ||
          width <= 0 || height <= 0 || width * height > 12000000 ||
          !Number.isFinite(view?.clientWidth) || !Number.isFinite(view?.clientHeight) ||
          x + width > view.clientWidth || y + height > view.clientHeight) {
        throw coded("INVALID_ARGUMENT", "Screenshot region must fit the current CSS viewport and pixel budget.");
      }
      const zoom = input.zoom ?? 1;
      if (!Number.isFinite(zoom) || zoom < 1 || zoom > 8) {
        throw coded("INVALID_ARGUMENT", "Screenshot zoom must be between 1 and 8.");
      }
      const scale = outputScale * zoom;
      if (width * height * scale ** 2 > MAX_FULL_PAGE_PIXELS) {
        throw coded("LIMIT_EXCEEDED", "Screenshot scaling exceeds the image pixel budget.");
      }
      raster = { x, y, width, height,
        outputWidth: Math.max(1, Math.round(width * scale)),
        outputHeight: Math.max(1, Math.round(height * scale)) };
    }
    if (input.fullPage === true) {
      throwIfAborted(signal, "screenshot", false);
      const contentSize = metrics?.cssContentSize ?? metrics?.contentSize;
      const width = Math.ceil(Number(contentSize?.width));
      const height = Math.ceil(Number(contentSize?.height));
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw coded("BROWSER_CAPABILITY_UNSUPPORTED", "Chrome did not expose full-page layout metrics.");
      }
      if (width * height * outputScale ** 2 > MAX_FULL_PAGE_PIXELS) {
        throw coded("LIMIT_EXCEEDED", "The personal browser page is too large for a bounded full-page screenshot.");
      }
      if ((Number(view.pageX) || 0) === 0 && (Number(view.pageY) || 0) === 0 &&
          width <= view.clientWidth && height <= view.clientHeight) {
        raster = { x: 0, y: 0, width, height,
          outputWidth: Math.max(1, Math.round(width * outputScale)),
          outputHeight: Math.max(1, Math.round(height * outputScale)) };
      } else {
        // Only an explicit full-page capture of offscreen content requires
        // native CDP emulation and can temporarily resize Chrome's surface.
        clip = { x: 0, y: 0, width, height, scale: outputScale / dpr };
      }
    } else if (!raster && input.scale !== "device" && dpr !== 1) {
      raster = { x: 0, y: 0, width: view.clientWidth, height: view.clientHeight,
        outputWidth: Math.floor(view.clientWidth), outputHeight: Math.floor(view.clientHeight) };
    }
    const sourceScale = dpr * (view.scale ?? 1);
    if (raster && (!Number.isFinite(sourceScale) || sourceScale <= 0)) {
      throw coded("STATE_NOT_REACHED", "Chrome screenshot viewport scale is not ready.");
    }
    if (raster && (Math.ceil(view.clientWidth * sourceScale) * Math.ceil(view.clientHeight * sourceScale) > MAX_FULL_PAGE_PIXELS ||
        raster.outputWidth * raster.outputHeight > MAX_FULL_PAGE_PIXELS)) {
      throw coded("LIMIT_EXCEEDED", "The personal browser viewport is too large for a bounded screenshot.");
    }

    // A genuinely hidden renderer may stop producing compositor surfaces.
    // Keep only this debugger's surface alive for the duration of capture.
    // Never activate the tab, retain screencast pixels, or publish a video.
    const visibility = await command("Runtime.evaluate", {
      expression: "document.visibilityState", returnByValue: true,
    });
    if (visibility?.result?.value === "hidden") {
      reportPhase?.("cdp-capture");
      let acknowledgeFirstFrame;
      const firstFrame = new Promise(resolve => { acknowledgeFirstFrame = resolve; });
      let acknowledging = false;
      screencastListener = (source, method, params) => {
        if (source.tabId !== chromeTabId || source.sessionId ||
            method !== "Page.screencastFrame" || !Number.isInteger(params?.sessionId) ||
            acknowledging) return;
        acknowledging = true;
        void sendScopedPersonalCommand(target, "Page.screencastFrameAck", {
          sessionId: params.sessionId,
        }).then(() => acknowledgeFirstFrame(), () => {}).finally(() => { acknowledging = false; });
      };
      chrome.debugger.onEvent.addListener(screencastListener);
      try {
        await command("Page.startScreencast", {
          format: "jpeg", quality: 50, maxWidth: 800, maxHeight: 600, everyNthFrame: 1,
        }, 3000);
        screencastStarted = true;
      } catch (error) {
        // An unacknowledged start can still complete later. Only the exact
        // debugger's confirmed retirement can resolve that uncertainty.
        screencastUncertain = !!interrupted;
        throw error;
      }
      let frameTimer;
      let frameAbort;
      try {
        await Promise.race([firstFrame, new Promise((_, reject) => {
          frameTimer = setTimeout(() => reject(coded("BROWSER_WORKER_TIMEOUT",
            "Hidden screenshot compositor did not produce a frame.")), 3000);
          frameAbort = () => reject(cancellationError("screenshot", signal, false));
          signal?.addEventListener("abort", frameAbort, { once: true });
          if (signal?.aborted) frameAbort();
        })]);
      } finally {
        clearTimeout(frameTimer);
        signal?.removeEventListener("abort", frameAbort);
      }
    }

    let data = "";
    const imageLimit=viewerFrame ? 524232 : MAX_SCREENSHOT_BASE64_CHARS;
    for (const quality of viewerFrame ? [65,50,35] : [80,65,50]) {
      throwIfAborted(signal, "screenshot", false);
      reportPhase?.("cdp-capture");
      const captured = await command("Page.captureScreenshot", {
        format: "jpeg",
        quality,
        fromSurface: true,
        captureBeyondViewport: Boolean(clip),
        ...(clip ? { clip } : {}),
      });
      data = typeof captured?.data === "string" ? captured.data : "";
      throwIfAborted(signal, "screenshot", false);
      if (data && raster) data = await rasterPersonalScreenshot(data, sourceScale, raster, quality);
      if (data && data.length <= imageLimit) break;
    }
    if (!data) throw coded("BROWSER_DISCONNECTED", "Chrome returned no screenshot data.");
    if (data.length > imageLimit) {
      throw coded("LIMIT_EXCEEDED", "The personal browser screenshot exceeds the bounded MCP payload budget.");
    }
    throwIfAborted(signal, "screenshot", false);
    if (localGrant) {
      const current = await requireOwnedMetadata(chromeTabId);
      if (localNavigated || current.localHtmlGrant?.documentId !== localGrant.documentId ||
          current.localHtmlGrant?.url !== localGrant.url) {
        throw coded("ACTION_BLOCKED_BY_POLICY", "The shared local HTML document changed during capture.");
      }
    }
    if(viewerWitness){
      const stamp=await stampCloudViewerJpeg(data);
      if(!stamp || !sameCloudViewerWitness(viewerWitness,await cloudViewerWitness(chromeTabId)))
        throw coded("ACTION_BLOCKED_BY_POLICY","Cloud viewer frame cannot be authenticated.");
      const now=Date.now();
      for(const [digest,entry] of cloudViewerDocuments)if(now-entry.at>5000)cloudViewerDocuments.delete(digest);
      if(cloudViewerDocuments.size>=256 || cloudViewerDocuments.has(stamp.digest))
        throw coded("LIMIT_EXCEEDED","Cloud frame witness budget exceeded.");
      cloudViewerDocuments.set(stamp.digest,{witness:viewerWitness,at:now});
      data=stamp.data;
    }
    captureCompleted = true;
    return {
      tabId: input.tabId,
      path: "personal://screenshot/" + crypto.randomUUID() + ".jpg",
      sizeBytes: base64ByteLength(data),
      mimeType: "image/jpeg",
      contentBase64: data,
    };
  } catch (error) {
    if (signal?.aborted) throw cancellationError("screenshot", signal, false);
    if (error && typeof error.code === "string") throw error;
    throw coded(
      "BROWSER_CAPABILITY_UNSUPPORTED",
      "Personal browser screenshot requires Chrome debugger access for the MCP-owned tab.",
    );
  } finally {
    if (localGrant) chrome.webNavigation.onCommitted.removeListener(observeLocalNavigation);
    reportPhase?.("debugger-detach");
    try {
      if (screencastStarted) {
        try {
          await command("Page.stopScreencast", undefined, 2000, true);
        } catch {
          screencastUncertain = true;
        }
      }
    } finally {
      if (screencastListener) chrome.debugger.onEvent.removeListener(screencastListener);
      // Never leave an uncertain start/stop on a reusable debugger. Shared
      // debuggers retain their fence until their exact owner retires them.
      if (interrupted || screencastUncertain) {
        await recoverInterruptedPersonalInput(target, attached, held,
          interrupted ?? Promise.resolve(), undefined, screencastUncertain);
      } else await detachGuardedDebugger(target, attached).catch(() => undefined);
    }
    if (captureCompleted && screencastUncertain) {
      throw coded("EXECUTION_STATE_INVALID", "Screenshot screencast cleanup could not be confirmed.");
    }
  }
}

function base64ByteLength(value) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor(value.length * 3 / 4) - padding;
}

async function goBack(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const metadata = await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "goBack", false);
  await preservePersonalConsole(chromeTabId, signal);
  await chrome.tabs.goBack(chromeTabId);
  try {
    await waitForTabComplete(chromeTabId, 10000, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  const tab = await chrome.tabs.get(chromeTabId);
  return { tab: toBrowserTab(metadata, tab) };
}

async function goForward(input, signal) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const metadata = await requireOwnedMetadata(chromeTabId);
  throwIfAborted(signal, "goForward", false);
  await preservePersonalConsole(chromeTabId, signal);
  await chrome.tabs.goForward(chromeTabId);
  try {
    await waitForTabComplete(chromeTabId, 10000, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  const tab = await chrome.tabs.get(chromeTabId);
  return { tab: toBrowserTab(metadata, tab) };
}

async function closeTab(input) {
  const chromeTabId = chromeTabIdFrom(input.tabId);
  const metadata = await requireOwnedMetadata(chromeTabId, true);
  if (metadata.protected || metadata.sticky) {
    throw coded("TAB_PROTECTED", "The personal browser tab is protected and cannot be closed directly.");
  }
  const current = await chrome.tabs.get(chromeTabId);
  if (Number.isInteger(metadata.mcpGroupId) && Number.isInteger(current.groupId) &&
      metadata.mcpGroupId !== current.groupId) {
    throw coded("TAB_NOT_OWNED", "The tab left its registered MCP group.");
  }
  await finalizePersonalDialog(chromeTabId, true);
  await resetPersonalViewport(chromeTabId, undefined, false).catch(() => undefined);
  if (CLOUD_MODE) await cloudQueue(()=>cloudRelease(chromeTabId));
  await chrome.tabs.remove(chromeTabId).catch(() => undefined);
  await removeOwnedTab(chromeTabId);
  return { tabId: input.tabId, completed: true };
}

async function finishTask(input) {
  const targets = await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    return Promise.all(Object.entries(owned)
      .filter(([, metadata]) => !input.taskId || metadata.taskId === input.taskId)
      .map(async ([key, metadata]) => {
        const current = await chrome.tabs.get(Number(key)).catch(() => undefined);
        // A missed group-change event must never close a tab the user took back.
        const detached = Number.isInteger(metadata.mcpGroupId) &&
          (!current || (Number.isInteger(current.groupId) && current.groupId !== metadata.mcpGroupId));
        return { chromeTabId: Number(key), tabId: metadata.tabId,
          mcpGroupId: metadata.mcpGroupId, shared: metadata.ownership === "user" || detached };
      }));
  });

  for (const target of targets) {
    if (CLOUD_MODE) await cloudQueue(()=>cloudRelease(target.chromeTabId));
    axTargetsByTab.delete(target.chromeTabId);
    await finalizePersonalDialog(target.chromeTabId, true);
    await resetPersonalViewport(target.chromeTabId, undefined, false).catch(() => undefined);
    if (await releasePersonalTaskDebugger(target.chromeTabId) === false) {
      throw coded("BROWSER_WORKER_TIMEOUT", "Chrome debugger retirement has not been confirmed; task not finished.");
    }
    if (!target.shared) await clearPersonalHandoff(target.chromeTabId);
  }
  if (input.pause === true) return pausePersonalTask(input.taskId, targets);
  await forgetMcpTaskGroups(input.taskId);
  if (input.keepOpen === true) {
    const groupedTabIds = [];
    for (const target of targets) {
      const current = await chrome.tabs.get(target.chromeTabId).catch(() => undefined);
      if (current && Number.isInteger(target.mcpGroupId) && current.groupId === target.mcpGroupId) {
        groupedTabIds.push(target.chromeTabId);
      }
    }
    if (groupedTabIds.length > 0) await chrome.tabs.ungroup(groupedTabIds);
    for (const target of targets) await clearPersonalHandoff(target.chromeTabId);
    for (const target of targets) if (target.shared) await setPersonalSharedBadge(target.chromeTabId, false);
    await notifyPersonalTaskFinished(input.taskId, 0, targets.length);
    await clearPersonalTaskQuestion(input.taskId).catch(() => undefined);
      await clearPersonalTaskApprovals(input.taskId, targets.map((target) => target.chromeTabId));
    await withOwnershipLock(async () => {
      const owned = await readOwnedTabs();
      for (const target of targets) delete owned[String(target.chromeTabId)];
      await writeOwnedTabs(owned);
    });
    return {
      completed: true,
      taskId: input.taskId,
      closedTabs: 0,
      closedTabIds: [],
      releasedTabs: targets.length,
      releasedTabIds: targets.map((target) => target.tabId),
      browserClosed: false,
    };
  }

  // Tabs the user shared are released, never closed.
  const closing = targets.filter((target) => !target.shared);
  const released = targets.filter((target) => target.shared);
  for (const target of closing) {
    await chrome.tabs.remove(target.chromeTabId).catch(() => undefined);
  }
  for (const target of released) await releasePersonalSharedTab(target.chromeTabId);
  // A released tab leaves the finished task's group too: the group is the sharing boundary.
  const releasedGrouped = [];
  for (const target of released) {
    const current = await chrome.tabs.get(target.chromeTabId).catch(() => undefined);
    if (current && Number.isInteger(target.mcpGroupId) && current.groupId === target.mcpGroupId) {
      releasedGrouped.push(target.chromeTabId);
    }
  }
  if (releasedGrouped.length > 0) await chrome.tabs.ungroup(releasedGrouped).catch(() => undefined);
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    for (const target of targets) delete owned[String(target.chromeTabId)];
    await writeOwnedTabs(owned);
  });
  await notifyPersonalTaskFinished(input.taskId, closing.length, released.length);
  await clearPersonalTaskQuestion(input.taskId).catch(() => undefined);
  await clearPersonalTaskApprovals(input.taskId, targets.map((target) => target.chromeTabId));
  return {
    completed: true,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    closedTabs: closing.length,
    closedTabIds: closing.map((target) => target.tabId),
    ...(released.length > 0 ? { releasedTabs: released.length,
      releasedTabIds: released.map((target) => target.tabId) } : {}),
    browserClosed: false,
  };
}

const MCP_TASK_GROUP_COLORS = ["blue", "green", "purple", "cyan", "orange", "pink", "red", "yellow"];
const MAX_MCP_GROUP_LABEL_CHARS = 24;

// Each task group gets its own label and color so two tasks never look like
// the same "MCP" group.
function mcpTaskGroupStyle(taskId, label) {
  let text = typeof label === "string" ? label.trim() : "";
  try {
    const url = new URL(text);
    if (url.hostname) text = url.hostname.replace(/^www[.]/u, "");
  } catch {
    // A free-text purpose is used as written.
  }
  if (text.length > MAX_MCP_GROUP_LABEL_CHARS) text = text.slice(0, MAX_MCP_GROUP_LABEL_CHARS - 1).trimEnd() + "…";
  let hash = 0;
  for (const char of taskId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return {
    title: text ? "MCP · " + text : "MCP",
    color: MCP_TASK_GROUP_COLORS[hash % MCP_TASK_GROUP_COLORS.length],
  };
}

// Resolve placement from a live tab still belonging to this exact task's
// group, not from Chrome focus, a cached group ID or another task.
async function findPersonalTaskPlacement(taskId, owned) {
  let windowId;
  for (const [key, metadata] of Object.entries(owned)) {
    if ((metadata?.taskId ?? metadata?.mcpGroupKey) !== taskId) continue;
    const tab = await chrome.tabs.get(Number(key)).catch(() => undefined);
    if (!tab || !Number.isInteger(tab.windowId) || tab.windowId < 0) continue;
    if (Number.isInteger(metadata.mcpGroupId) && metadata.mcpGroupId >= 0 &&
        tab.groupId === metadata.mcpGroupId) {
      return { windowId: tab.windowId, groupId: tab.groupId };
    }
    if (metadata.ownership === "mcp" && !Number.isInteger(metadata.mcpGroupId) && tab.groupId === -1) {
      windowId ??= tab.windowId;
    }
  }
  return windowId === undefined ? undefined : { windowId };
}

// First grouping remains best effort. Once a live group exists, never
// silently create a second group when Chrome rejects joining the first.
async function assignMcpTaskGroup(chromeTabId, taskId, placement, label) {
  const existingGroupId = placement?.groupId;
  if (Number.isInteger(existingGroupId)) {
    try {
      const groupId = await chrome.tabs.group({ tabIds: chromeTabId, groupId: existingGroupId });
      await rememberMcpGroup(groupId, taskId);
      return groupId;
    } catch {
      throw coded("STATE_NOT_REACHED", "The task's Chrome group changed or could not accept the new tab. No replacement group was created.");
    }
  }
  let groupId;
  try {
    groupId = await chrome.tabs.group({ tabIds: chromeTabId });
  } catch {
    return undefined;
  }
  try {
    await chrome.tabGroups.update(groupId, mcpTaskGroupStyle(taskId, label));
  } catch {
    // The tab is grouped even when Chrome refuses the title or color.
  }
  await rememberMcpGroup(groupId, taskId);
  return groupId;
}

// The task's tab group is its sharing boundary, as in Claude's own browser
// tool: a tab the user drags into an MCP group is shared with that task, a tab
// a task page opens there belongs to the task, and any tab dragged out of the
// group goes back to the user, still open. The approved plan still bounds what
// MCP may do in any of them.
const PERSONAL_GROUP_TASKS_KEY = "mcpV3GroupTasks";
const PERSONAL_PENDING_SHARES_KEY = "mcpV3PendingShares";
const PERSONAL_RECOVERED_GROUP_TABS_KEY = "mcpV3RecoveredGroupTabs";
const PERSONAL_CONFIRM_DRAG_KEY = "mcpV3ConfirmDragShare";
const MAX_PERSONAL_TASK_TABS = 20;
const PERSONAL_PAUSE_LIMIT_MS = 24 * 60 * 60 * 1000;
const PERSONAL_PAUSED_SUFFIX = " (em espera)";
// A toolbar share group is keyed by this prefix and is not a task.
const PERSONAL_POPUP_SHARE_PREFIX = "shared-";
// Tabs the extension itself is opening or regrouping: their group change is not the user's.
const pendingMcpTabs = new Set();
const personalSessionMapQueues = new Map();

async function readSessionMap(key) {
  const value = await chrome.storage.session.get(key).catch(() => ({}));
  const map = value?.[key];
  return map && typeof map === "object" ? map : {};
}

function changeSessionMap(key, change) {
  const next = (personalSessionMapQueues.get(key) ?? Promise.resolve()).then(async () => {
    // A failed read must not overwrite the session map with an empty object.
    const value = await chrome.storage.session.get(key);
    const map = value?.[key] && typeof value[key] === "object" ? value[key] : {};
    change(map);
    await chrome.storage.session.set({ [key]: map });
  });
  const tail = next.then(() => undefined, () => undefined);
  personalSessionMapQueues.set(key, tail);
  return next.finally(() => {
    if (personalSessionMapQueues.get(key) === tail) personalSessionMapQueues.delete(key);
  });
}

async function rememberMcpGroup(groupId, taskId) {
  await changeSessionMap(PERSONAL_GROUP_TASKS_KEY, (groups) => { groups[String(groupId)] = taskId; })
    .catch(() => undefined);
}

async function mcpGroupTask(groupId) {
  if (!Number.isInteger(groupId) || groupId < 0) return undefined;
  const known = (await readSessionMap(PERSONAL_GROUP_TASKS_KEY))[String(groupId)];
  // Recover only a consistent association backed by live registered tabs.
  // A visual group name on its own is never authorization.
  const candidates = new Set();
  let registered = false;
  for (const [key, metadata] of Object.entries(await readOwnedTabs())) {
    if (metadata?.mcpGroupId !== groupId) continue;
    const tab = await chrome.tabs.get(Number(key)).catch(() => undefined);
    if (tab?.groupId !== groupId) continue;
    // Group membership is independent of the document currently loaded in a
    // shared HTML tab. File authorization is checked at operation dispatch.
    registered = true;
    const owner = metadata.taskId ?? metadata.mcpGroupKey;
    if (typeof owner === "string") candidates.add(owner);
  }
  if (candidates.size > 1 || (candidates.size === 1 && typeof known === "string" &&
      !candidates.has(known))) return undefined;
  if (typeof known === "string" && registered) return known;
  if (candidates.size !== 1) return undefined;
  const recovered = [...candidates][0];
  await rememberMcpGroup(groupId, recovered);
  return recovered;
}

function isMcpVisualGroup(group) {
  const title = group?.title;
  return title === "MCP" || (typeof title === "string" && title.startsWith("MCP · "));
}

async function personalSharingDiagnostics(observedGroups, detachedTabCount, taskId) {
  const groups = [...observedGroups.values()].slice(0, 100);
  let unregisteredGroupCount = 0;
  if (!taskId && chrome.tabGroups?.query) {
    const liveGroups = await chrome.tabGroups.query({}).catch(() => undefined);
    if (!Array.isArray(liveGroups)) {
      throw coded("BROWSER_DISCONNECTED", "Chrome could not enumerate MCP groups.");
    }
    unregisteredGroupCount = liveGroups.filter(group => isMcpVisualGroup(group) &&
      !observedGroups.has(group.id)).length;
  }
  const refusal = !taskId ? (await chrome.storage.session.get(PERSONAL_SHARE_REFUSAL_KEY)
    .catch(() => ({})))?.[PERSONAL_SHARE_REFUSAL_KEY] : undefined;
  const lastRefusal = refusal && ["LOCAL_FILE_ACCESS_REQUIRED", "NAVIGATION_BLOCKED", "GROUP_LIMIT", "SHARE_FAILED"].includes(refusal.code) &&
    typeof refusal.at === "string" ? { code: refusal.code, at: refusal.at } : undefined;
  if (!groups.length && !unregisteredGroupCount && !detachedTabCount && !lastRefusal) return undefined;
  return { groups, unregisteredGroupCount, detachedTabCount, ...(lastRefusal ? { lastRefusal } : {}) };
}

async function forgetMcpTaskGroups(taskId) {
  await changeSessionMap(PERSONAL_GROUP_TASKS_KEY, (groups) => {
    for (const [groupId, owner] of Object.entries(groups)) if (taskId === undefined || owner === taskId) delete groups[groupId];
  }).catch(() => undefined);
}

function countPersonalTaskTabs(owned, taskId) {
  return Object.values(owned).filter((metadata) => (metadata?.taskId ?? metadata?.mcpGroupKey) === taskId).length;
}

function enforcePersonalTaskTabLimit(owned, taskId) {
  if (countPersonalTaskTabs(owned, taskId) >= MAX_PERSONAL_TASK_TABS) {
    throw coded("LIMIT_EXCEEDED", "Task " + taskId + " already has " + MAX_PERSONAL_TASK_TABS +
      " tabs. Reuse one with browser_navigate or close one before opening another.");
  }
}

function followPersonalTabGroup(chromeTabId, groupId) {
  if (pendingMcpTabs.has(chromeTabId)) return Promise.resolve();
  return enqueueMutation("group:" + chromeTabId, async () => {
    if (pendingMcpTabs.has(chromeTabId)) return;
    // Events can arrive late, after MCP regrouped the tab: act on its group now.
    const live = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    if (!live) return;
    if (Number.isInteger(live.groupId)) groupId = live.groupId;
    const groupTask = await mcpGroupTask(groupId);
    const excluded = await readSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY);
    if (Object.entries(excluded).some(([key, entry]) => key !== String(groupId) &&
        Array.isArray(entry?.excludedTabIds) && entry.excludedTabIds.includes(chromeTabId))) {
      await changeSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY, (groups) => {
        for (const [key, entry] of Object.entries(groups)) {
          if (key !== String(groupId) && Array.isArray(entry?.excludedTabIds)) {
            entry.excludedTabIds = entry.excludedTabIds.filter(id => id !== chromeTabId);
          }
        }
      });
    }
    const metadata = (await readOwnedTabs())[String(chromeTabId)];
    if (metadata) {
      if (Number.isInteger(metadata.mcpGroupId) && metadata.mcpGroupId === groupId) return;
      if (typeof metadata.taskId === "string" && metadata.taskId === groupTask) return;
      if (!Number.isInteger(metadata.mcpGroupId)) {
        // A user-shared tab outside any group joins the group it is
        // dragged into; any other tab that sat in no group stays as it is.
        if (metadata.ownership === "user" && metadata.taskId === undefined && groupTask) {
          await attachSharedTabToTask(chromeTabId, groupTask, groupId);
        }
        return;
      }
      // Only a tab that sat in its task's group can leave it.
      await releasePersonalGroupTab(chromeTabId, metadata);
    }
    await changeSessionMap(PERSONAL_PENDING_SHARES_KEY, (shares) => { delete shares[String(chromeTabId)]; })
      .catch(() => undefined);
    if (groupTask) await joinPersonalTaskGroup(chromeTabId, groupTask, groupId);
  }).catch(() => recordPersonalShareRefusal(chromeTabId, "SHARE_FAILED"));
}

function isPopupShareGroup(taskId) {
  return typeof taskId === "string" && taskId.startsWith(PERSONAL_POPUP_SHARE_PREFIX);
}

async function attachSharedTabToTask(chromeTabId, taskId, groupId) {
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    const metadata = owned[String(chromeTabId)];
    if (!metadata) return;
    owned[String(chromeTabId)] = { ...metadata,
      ...(isPopupShareGroup(taskId) ? {} : { taskId }), mcpGroupId: groupId, mcpGroupKey: taskId };
    await writeOwnedTabs(owned);
  });
}

async function releasePersonalGroupTab(chromeTabId, metadata) {
  if (metadata.ownership === "user") {
    await releasePersonalSharedTab(chromeTabId);
    return;
  }
  axTargetsByTab.delete(chromeTabId);
  await finalizePersonalDialog(chromeTabId, true);
  await resetPersonalViewport(chromeTabId, undefined, false).catch(() => undefined);
  await clearPersonalHandoff(chromeTabId);
  await removeOwnedTab(chromeTabId);
  await clearPersonalTabApprovals(chromeTabId);
}

async function joinPersonalTaskGroup(chromeTabId, taskId, groupId) {
  const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
  if (!tab) return;
  // Recovered groups accept new arrivals, not pre-existing orphan siblings.
  // Missing recovery provenance (including old versions) remains fail-closed.
  if (taskId.startsWith("shared-recovered-")) {
    const entry = (await readSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY))[String(groupId)];
    if (entry?.taskId !== taskId || !Array.isArray(entry.excludedTabIds) || entry.excludedTabIds.includes(chromeTabId)) return;
  }
  // A user moving an already-open file into a registered group is consent.
  // A newly opened child of a page is not evidence of such a gesture.
  if (/^file:/i.test(tab.url || "")) {
    if (Number.isInteger(tab.openerTabId)) {
      await refusePersonalGroupShare(chromeTabId, "Abra o arquivo local explicitamente ou mova uma aba sem opener.", "NAVIGATION_BLOCKED");
      return;
    }
    try { await readLocalHtmlGrant(tab); }
    catch (error) {
      await refusePersonalGroupShare(chromeTabId, "Autorize o acesso a arquivos nas configurações do Chrome.", error?.code === "LOCAL_FILE_ACCESS_REQUIRED" ? "LOCAL_FILE_ACCESS_REQUIRED" : "NAVIGATION_BLOCKED");
      return;
    }
  }
  const now = new Date().toISOString();
  const httpUrl = typeof tab.url === "string" && /^https?:/u.test(tab.url) ? tab.url : undefined;
  const child = await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    const opener = Number.isInteger(tab.openerTabId) ? owned[String(tab.openerTabId)] : undefined;
    if (opener?.ownership !== "mcp" || opener.taskId !== taskId) return false;
    if (countPersonalTaskTabs(owned, taskId) >= MAX_PERSONAL_TASK_TABS) return undefined;
    // A page of the task opened this tab: it is the task's, held to the same plan.
    owned[String(chromeTabId)] = {
      tabId: PERSONAL_PREFIX + chromeTabId, taskId, lifecycle: "task-scoped", ownership: "mcp",
      purpose: "Aba aberta por uma página da tarefa", reusable: false, protected: false, sticky: false,
      mcpGroupId: groupId, createdAt: now, lastUsedAt: now, ...(httpUrl ? { requestedUrl: httpUrl } : {}),
    };
    await writeOwnedTabs(owned);
    return true;
  });
  if (child === true) return;
  if (child === undefined) {
    await refusePersonalGroupShare(chromeTabId, "A tarefa já tem " + MAX_PERSONAL_TASK_TABS + " abas.", "GROUP_LIMIT");
    return;
  }
  try {
    if (!localHtmlUrl(tab.url)) personalShareTarget(tab.url);
  } catch {
    await refusePersonalGroupShare(chromeTabId, "Endereço privado, local ou página interna do Chrome.");
    return;
  }
  const title = await mcpGroupTitle(groupId);
  if (await personalDragShareNeedsConfirmation()) {
    // An explicit user choice is needed if this optional confirmation is enabled.
    await changeSessionMap(PERSONAL_PENDING_SHARES_KEY, (shares) => {
      shares[String(chromeTabId)] = { taskId, groupId, title };
    });
    await Promise.resolve(chrome.action?.setBadgeText?.({ tabId: chromeTabId, text: "?" })).catch(() => undefined);
    await notifyPersonalShare(chromeTabId, "Compartilhar esta aba com " + title + "?",
      "Confirme pela notificação do Chrome.");
    return;
  }
  if (await sharePersonalTabWithTask(chromeTabId, taskId, groupId)) {
    await notifyPersonalShare(chromeTabId, "Aba compartilhada com " + title,
      String(tab.title || "").slice(0, 120) + " Para parar, tire a aba do grupo ou use o MCP V3.");
  }
}

async function sharePersonalTabWithTask(chromeTabId, taskId, groupId) {
  const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
  if (!tab || tab.groupId !== groupId) return false;
  let url;
  let localHtmlGrant;
  try {
    localHtmlGrant = localHtmlUrl(tab.url) ? await readLocalHtmlGrant(tab) : undefined;
    url = localHtmlGrant ? undefined : personalShareTarget(tab.url);
  } catch {
    return false;
  }
  const shared = await withOwnershipLock(async () => {
    const current = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    if (!current || current.groupId !== groupId || current.url !== tab.url) return false;
    if (localHtmlGrant && (await readLocalHtmlGrant(current)).documentId !== localHtmlGrant.documentId) return false;
    const owned = await readOwnedTabs();
    if (owned[String(chromeTabId)] || countPersonalTaskTabs(owned, taskId) >= MAX_PERSONAL_TASK_TABS) return false;
    const now = new Date().toISOString();
    owned[String(chromeTabId)] = {
      tabId: PERSONAL_PREFIX + chromeTabId, ...(isPopupShareGroup(taskId) ? {} : { taskId }),
      lifecycle: "external", ownership: "user",
      purpose: "Aba compartilhada pelo usuário", reusable: false, protected: true, sticky: false,
      mcpGroupId: groupId, mcpGroupKey: taskId, createdAt: now, lastUsedAt: now, ...(url ? { requestedUrl: url } : {}),
      ...(localHtmlGrant ? { localHtmlGrant } : {}),
    };
    await writeOwnedTabs(owned);
    return true;
  });
  if (shared) await setPersonalSharedBadge(chromeTabId, true);
  return shared;
}

async function readPendingPersonalShare(chromeTabId) {
  return (await readSessionMap(PERSONAL_PENDING_SHARES_KEY))[String(chromeTabId)];
}

// A legacy pending share may only be answered by an explicit trusted extension action.
async function answerPersonalShare(chromeTabId, share) {
  const pending = await readPendingPersonalShare(chromeTabId);
  await changeSessionMap(PERSONAL_PENDING_SHARES_KEY, (shares) => { delete shares[String(chromeTabId)]; })
    .catch(() => undefined);
  await Promise.resolve(chrome.notifications?.clear?.("mcp-share:" + chromeTabId)).catch(() => undefined);
  if (pending && share && await sharePersonalTabWithTask(chromeTabId, pending.taskId, pending.groupId)) return;
  await setPersonalSharedBadge(chromeTabId, false);
  await chrome.tabs.ungroup(chromeTabId).catch(() => undefined);
}

async function refusePersonalGroupShare(chromeTabId, reason, code = "NAVIGATION_BLOCKED") {
  await chrome.tabs.ungroup(chromeTabId).catch(() => undefined);
  await recordPersonalShareRefusal(chromeTabId, code, reason);
}

const PERSONAL_SHARE_REFUSAL_KEY = "mcpV3LastShareRefusal";
async function recordPersonalShareRefusal(chromeTabId, code, reason) {
  const messages = {
    LOCAL_FILE_ACCESS_REQUIRED: "Autorize o acesso a arquivos nas configurações do Chrome para abrir ou compartilhar arquivos locais.",
    NAVIGATION_BLOCKED: "Endereço não permitido ou documento local não confirmado.",
    GROUP_LIMIT: "A tarefa atingiu seu limite de abas.",
    SHARE_FAILED: "O Chrome não confirmou o compartilhamento. Confira o grupo e tente novamente.",
  };
  const safeCode = Object.hasOwn(messages, code) ? code : "SHARE_FAILED";
  await chrome.storage.session.set({ [PERSONAL_SHARE_REFUSAL_KEY]: { code: safeCode, at: new Date().toISOString() } })
    .catch(() => undefined);
  if (Number.isSafeInteger(chromeTabId)) await notifyPersonalShare(chromeTabId,
    "Compartilhamento MCP recusado", reason || messages[safeCode]);
}

// A heads-up only. The group gesture already authorizes sharing by default.
async function notifyPersonalShare(chromeTabId, title, message) {
  await Promise.resolve(chrome.notifications?.create?.("mcp-share:" + chromeTabId, {
    type: "basic", iconUrl: PERSONAL_NOTIFICATION_ICON, title, message: message || " ", priority: 1,
  })).catch(() => undefined);
}

async function personalDragShareNeedsConfirmation() {
  // Dragging into the named task group is already an explicit user gesture.
  return false;
}

async function mcpGroupTitle(groupId) {
  const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
  const title = String(group?.title || "MCP");
  return title.endsWith(PERSONAL_PAUSED_SUFFIX) ? title.slice(0, -PERSONAL_PAUSED_SUFFIX.length) : title;
}

// A paused task keeps its tabs in its group, collapsed, until the agent comes
// back with
// browser_open for it). Nothing acts in a paused tab before that.
async function pausePersonalTask(taskId, targets) {
  const pausedAt = new Date().toISOString();
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    for (const target of targets) {
      const metadata = owned[String(target.chromeTabId)];
      if (metadata) owned[String(target.chromeTabId)] = { ...metadata, paused: true, pausedAt };
    }
    await writeOwnedTabs(owned);
  });
  await stylePersonalTaskGroups(targets.map((target) => target.chromeTabId), true);
  await clearPersonalTaskApprovals(taskId, targets.map((target) => target.chromeTabId));
  return {
    completed: true, taskId, closedTabs: 0, closedTabIds: [],
    pausedTabs: targets.length, pausedTabIds: targets.map((target) => target.tabId), browserClosed: false,
  };
}

async function resumePersonalTask(taskId) {
  const resumed = await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    const ids = [];
    for (const [key, metadata] of Object.entries(owned)) {
      if (metadata?.taskId !== taskId || metadata.paused !== true) continue;
      const { paused: _paused, pausedAt: _pausedAt, ...active } = metadata;
      owned[key] = { ...active, lastUsedAt: new Date().toISOString() };
      ids.push(Number(key));
    }
    if (ids.length > 0) await writeOwnedTabs(owned);
    return ids;
  });
  if (resumed.length > 0) await stylePersonalTaskGroups(resumed, false);
  return resumed.length;
}

async function stylePersonalTaskGroups(chromeTabIds, paused) {
  const groupIds = new Set();
  for (const chromeTabId of chromeTabIds) {
    const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    if (Number.isInteger(tab?.groupId) && tab.groupId >= 0) groupIds.add(tab.groupId);
  }
  for (const groupId of groupIds) {
    const title = await mcpGroupTitle(groupId);
    await chrome.tabGroups.update(groupId, paused
      ? { collapsed: true, title: title + PERSONAL_PAUSED_SUFFIX }
      : { collapsed: false, title }).catch(() => undefined);
  }
}

async function refusePausedPersonalTab(operation, input) {
  if (["tabs", "open", "closeTab", "finishTask"].includes(operation) || typeof input?.tabId !== "string") return;
  let chromeTabId;
  try {
    chromeTabId = chromeTabIdFrom(input.tabId);
  } catch {
    return;
  }
  const metadata = (await readOwnedTabs())[String(chromeTabId)];
  if (metadata?.paused !== true) return;
  throw coded("ACTION_BLOCKED_BY_POLICY", "Task " + metadata.taskId +
    " is paused. Call browser_open with its taskId to resume its tabs.");
}

// Paused tasks nobody came back to close after a day, like a finished task.
async function sweepPausedPersonalTasks() {
  const cutoff = Date.now() - PERSONAL_PAUSE_LIMIT_MS;
  const expired = new Set(Object.values(await readOwnedTabs())
    .filter((metadata) => metadata?.paused === true && Date.parse(metadata.pausedAt) < cutoff)
    .map((metadata) => metadata.taskId));
  for (const taskId of expired) if (typeof taskId === "string") await finishTask({ taskId }).catch(() => undefined);
}

async function requireOwnedMetadata(chromeTabId, forCleanup = false, forNavigation = false) {
  return withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    const metadata = owned[String(chromeTabId)];
    if (!metadata) throw coded("TAB_NOT_OWNED", "The Chrome tab is not owned by MCP V3 personal browser mode.");
    const tab = await chrome.tabs.get(chromeTabId).catch(() => undefined);
    if (!tab) {
      delete owned[String(chromeTabId)];
      await writeOwnedTabs(owned);
      throw coded("TAB_NOT_FOUND", "The personal browser tab no longer exists.");
    }
    // The registered group remains the authority across HTTP(S) redirects.
    // Local files and protected origins retain their own checks.
    if (!forCleanup) {
      if (CLOUD_MODE) cloudRequire(chromeTabId,tab.url);
      if (Number.isInteger(metadata.mcpGroupId) && Number.isInteger(tab.groupId) &&
          metadata.mcpGroupId !== tab.groupId) {
        throw coded("TAB_NOT_OWNED", "The tab left its registered MCP group; share it explicitly again.");
      }
      if (metadata.localHtmlGrant) {
        const grant = await refreshLocalHtmlGrant(chromeTabId, metadata, tab);
        if (grant.documentId !== metadata.localHtmlGrant.documentId) {
          metadata.localHtmlGrant = grant;
          await writeOwnedTabs(owned);
        }
      } else if (!forNavigation || !personalChromePageUrl(tab.url)) assertPersonalNavigationTarget(tab.url);
    }
    return { ...metadata };
  });
}

async function updateMetadata(chromeTabId, metadata) {
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    if (!owned[String(chromeTabId)]) {
      throw coded("TAB_NOT_OWNED", "The Chrome tab is not owned by MCP V3 personal browser mode.");
    }
    owned[String(chromeTabId)] = metadata;
    await writeOwnedTabs(owned);
  });
}

async function removeOwnedTab(chromeTabId) {
  personalLegacyRefsByTab.delete(chromeTabId);
  axTargetsByTab.delete(chromeTabId);
  await clearPersonalConsoleHistory(String(chromeTabId));
  await stopPersonalNetworkCapture(chromeTabId);
  personalNetworkEntries.delete(String(chromeTabId));
  await releasePersonalTaskDebugger(chromeTabId);
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    if (!owned[String(chromeTabId)]) return;
    delete owned[String(chromeTabId)];
    await writeOwnedTabs(owned);
  });
}

async function readOwnedTabs() {
  const value = await chrome.storage.local.get(OWNED_TABS_KEY);
  const owned = value[OWNED_TABS_KEY];
  return owned && typeof owned === "object" ? owned : {};
}

async function writeOwnedTabs(owned) {
  await chrome.storage.local.set({ [OWNED_TABS_KEY]: owned });
}

function toBrowserTab(metadata, tab) {
  const { mcpGroupId: _mcpGroupId, mcpGroupKey: _mcpGroupKey, localHtmlGrant,
    lockedUrl: _lockedUrl, generatedTaskId: _generatedTaskId,
    pausedAt: _pausedAt, ...publicMetadata } = metadata;
  return {
    ...publicMetadata,
    ...(localHtmlGrant ? { localHtmlShared: true } : {}),
    ...(typeof tab.url === "string" &&
      (tab.url.startsWith("http://") || tab.url.startsWith("https://") || localHtmlGrant?.url === tab.url || personalChromePageUrl(tab.url))
      ? { url: tab.url }
      : {}),
    ...(typeof tab.title === "string" ? { title: tab.title.slice(0, 500) } : {}),
  };
}

function chromeTabIdFrom(tabId) {
  const match = /^personal:(\\d+)$/u.exec(String(tabId));
  if (!match) throw coded("STALE_TAB_ID", "Invalid personal browser tab id.");
  return Number(match[1]);
}

async function waitForTabComplete(tabId, timeoutMs, signal) {
  throwIfAborted(signal, "navigation", false);
  const current = await chrome.tabs.get(tabId);
  if (current.status === "complete") return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      signal?.removeEventListener("abort", onAbort);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Tab load timeout"));
    }, timeoutMs);
    const onAbort = () => {
      cleanup();
      reject(cancellationError("navigation", signal, true));
    };
    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      cleanup();
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    chrome.tabs.onUpdated.addListener(onUpdated);
    // The load may finish between tabs.get and listener registration.
    if (signal?.aborted) { onAbort(); return; }
    chrome.tabs.get(tabId).then((latest) => onUpdated(tabId, latest), (error) => {
      cleanup(); reject(error);
    });
  });
}

${PERSONAL_DOM_SETTLE_SOURCE}
function snapshotPage(generation, compact = false) {
  // Private isolated-world data: never mark, rewrite or clean the page's DOM.
  globalThis.__mcpV3PageInstanceId ??= generation;
  globalThis.__mcpV3StableElementRefs ??= new WeakMap();
  const selector = [
    "a[href]",
    "button",
    "input",
    "textarea",
    "select",
    "summary",
    "canvas",
    "svg",
    "[role='button']",
    "[role='link']",
    "[role='textbox']",
    "[role='checkbox']",
    "[role='radio']",
    "[role='combobox']",
    "[role='listbox']",
    "[role='option']",
    "[role='menuitem']",
    "[role='tab']",
    "[role='switch']",
    "[role='slider']",
    "[role='spinbutton']",
    "[contenteditable='true']",
    "[draggable='true']",
    "[tabindex]:not([tabindex='-1'])",
    "[role='gridcell']",
    "[role='row']",
    "[role='treeitem']",
    "[role='menuitemcheckbox']",
    "[aria-haspopup]",
  ].join(",");
  const refs = [];
  const previousLive = globalThis.__mcpV3OwnedRefElements;
  const previousLinks = globalThis.__mcpV3NavigationLinkKeys ?? new Map();
  const previousByKey = new Map(Array.from(previousLinks, ([ref, key]) => [key, ref]));
  const linkKeys = new Map();
  globalThis.__mcpV3NavigationLinkKeys = linkKeys;
  let idCounts;
  const liveRefs = new Map();
  globalThis.__mcpV3OwnedRefElements = liveRefs;
  const refMetadata = new Map();
  globalThis.__mcpV3OwnedRefMetadata = refMetadata;
  const refLines = [];
  const refPriorities = [];
  const previousRefs = globalThis.__mcpV3PreviousSnapshotRefs ?? new Set();
  const focused = document.activeElement;
  const elements = [];
  const seenElements = new Set();
  let visitedRoots = 0;
  let inspectedNodes = 0;
  const collect = (root, depth) => {
    if (depth > 6 || ++visitedRoots > 128 || inspectedNodes >= 10000 || elements.length >= 2000) return;
    for (const element of root.querySelectorAll(selector)) {
      if (elements.length >= 2000) break;
      if (!seenElements.has(element)) { seenElements.add(element); elements.push(element); }
    }
    // Open shadow roots are reachable through their host; closed roots and
    // cross-origin frames are not, and must not be silently claimed.
    for (const element of root.querySelectorAll("*")) {
      if (++inspectedNodes > 10000 || elements.length >= 2000) break;
      if (element.shadowRoot) collect(element.shadowRoot, depth + 1);
      // Monaco tokens and legacy clickable spans may lack semantic roles.
      // Only pointer-cursor leaf nodes become click targets; keep the DOM
      // inspection and ref budgets unchanged.
      if (elements.length < 2000 && !seenElements.has(element) &&
          element.childElementCount === 0 && getComputedStyle(element).cursor === "pointer") {
        seenElements.add(element);
        elements.push(element);
      }
    }
  };
  collect(document, 0);
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index];
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (rect.width === 0 || rect.height === 0) {
      // Monaco's native EditContext has zero width by design. Bind the
      // actual editing control, not its decorative IME textarea. Only a
      // connected textbox inside a visible Monaco surface qualifies.
      const host = rect.width === 0 && rect.height > 0 && element.isConnected &&
        element.editContext != null && element.getAttribute("role") === "textbox"
        ? element.closest?.(".monaco-editor") : null;
      if (!host?.isConnected) continue;
      const hostStyle = getComputedStyle(host);
      const hostRect = host.getBoundingClientRect();
      if (hostStyle.display === "none" || hostStyle.visibility === "hidden" ||
          hostRect.width <= 0 || hostRect.height <= 0) continue;
    }
    // A native link, checkbox or field keeps its semantic role even when it
    // uses cursor:pointer or tabindex. The guarded click probe must see the
    // same role; only an otherwise generic element becomes a button.
    const declaredRole = element.getAttribute("role");
    const nativeRole = declaredRole || defaultRole(element);
    const role = !declaredRole && nativeRole === "generic" &&
      ((element.getAttribute("tabindex") !== null && element.getAttribute("tabindex") !== "-1") ||
       element.getAttribute("aria-haspopup") !== null ||
       (element.childElementCount === 0 && style.cursor === "pointer"))
      ? "button" : nativeRole;
    const name = normalizeText(accessibleName(element, role)).slice(0, 500);
    const key = navigationLinkKey(element, role, name);
    let ref = globalThis.__mcpV3StableElementRefs.get(element);
    if (ref && previousLinks.has(ref) && previousLinks.get(ref) !== key) ref = undefined;
    if (!ref && key) {
      const priorRef = previousByKey.get(key);
      const priorElement = previousLive?.get(priorRef);
      if (priorElement && !priorElement.isConnected && !liveRefs.has(priorRef)) ref = priorRef;
    }
    if (!ref || liveRefs.has(ref)) ref = "p-" + generation + "-" + (refs.length + 1);
    globalThis.__mcpV3StableElementRefs.set(element, ref);
    liveRefs.set(ref, element);
    if (key) linkKeys.set(ref, key);
    const states = semanticStates(element, role);
    refs.push({ ref, role, name });
    refMetadata.set(ref, { ref, role, name });
    refLines.push(
      "- " + role +
      (name ? " " + JSON.stringify(name) : "") +
      (states.length ? " " + states.map((state) => "[" + state + "]").join(" ") : "") +
      " [ref=" + ref + "]",
    );
    // Prioritize the control that has focus, an open dialog/panel and newly
    // materialized controls before old page chrome in compact action states.
    const activePanel = element.closest?.('[role="dialog"], [aria-modal="true"], [aria-expanded="true"]');
    refPriorities.push((focused && (element === focused || element.contains?.(focused))) ? 0 :
      activePanel || element.getAttribute("aria-expanded") === "true" ? 1 :
      !previousRefs.has(ref) ? 2 : 3);
    if (refs.length >= 2000) break;
  }
  globalThis.__mcpV3PreviousSnapshotRefs = new Set(refs.map((item) => item.ref));
  const fullText = compact ? "" : String(document.body?.innerText || "");
  const pageText = fullText.slice(0, 20000);
  const prioritized = compact ? refLines.map((line, index) => ({ line, index }))
    .sort((a, b) => refPriorities[a.index] - refPriorities[b.index] || a.index - b.index)
    .map((entry) => entry.line) : refLines;
  const refText = prioritized.join("\\n");
  return {
    url: location.href,
    title: document.title || "",
    pageInstanceId: globalThis.__mcpV3PageInstanceId,
    content: compact ? refText : pageText + (refText ? "\\n\\nInteractive elements:\\n" + refText : ""),
    ...(fullText.length > 20000 ? { truncated: true } : {}),
    refs,
  };

  // A recreated DOM node is not the original target. Only retain a ref for
  // a uniquely keyed native same-origin navigation link with the exact same
  // destination, name and page. Never infer a button/form identity from text.
  function navigationLinkKey(element, role, name) {
    const id = element.getAttribute("id");
    if (role !== "link" || element.tagName !== "A" || !id || id.length > 128 ||
        element.getRootNode?.() !== document || !name ||
        element.getAttribute("download") !== null || element.getAttribute("onclick") !== null ||
        element.getAttribute("target") && element.getAttribute("target") !== "_self") return undefined;
    if (!idCounts) {
      const identified = document.querySelectorAll("[id]");
      idCounts = new Map();
      if (identified.length <= 10000) {
        for (const item of identified) {
          const itemId = item.getAttribute("id");
          idCounts.set(itemId, (idCounts.get(itemId) || 0) + 1);
        }
      }
    }
    if (idCounts.get(id) !== 1 || !/^https?:\\/\\//u.test(element.href || "")) return undefined;
    try {
      if (new URL(element.href).origin !== new URL(location.href).origin) return undefined;
    } catch { return undefined; }
    return JSON.stringify([location.href, id, element.href, name]);
  }

  function defaultRole(element) {
    const tag = element.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "canvas" || tag === "svg") return "canvas";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return element.multiple ? "listbox" : "combobox";
    if (tag === "input") {
      const type = String(element.getAttribute("type") || "text").toLowerCase();
      if (["button", "submit", "reset", "image", "file"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      return "textbox";
    }
    if (element.isContentEditable) return "textbox";
    return "generic";
  }

  function semanticStates(element, role) {
    const states = [];
    if (element.disabled === true || element.getAttribute("aria-disabled") === "true") states.push("disabled");
    if (element.required === true || element.getAttribute("aria-required") === "true") states.push("required");
    if (["checkbox", "radio", "switch"].includes(role)) {
      const ariaChecked = element.getAttribute("aria-checked");
      const checked = typeof element.checked === "boolean"
        ? element.checked
        : ariaChecked === "true"
          ? true
          : ariaChecked === "false"
            ? false
            : undefined;
      if (checked !== undefined) states.push(checked ? "checked" : "unchecked");
    }
    if (role === "option") {
      const ariaSelected = element.getAttribute("aria-selected");
      const selected = typeof element.selected === "boolean"
        ? element.selected
        : ariaSelected === "true"
          ? true
          : ariaSelected === "false"
            ? false
            : undefined;
      if (selected !== undefined) states.push(selected ? "selected" : "unselected");
    }
    const expanded = element.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") states.push("expanded=" + expanded);
    const pressed = element.getAttribute("aria-pressed");
    if (pressed === "true" || pressed === "false" || pressed === "mixed") states.push("pressed=" + pressed);
    return states;
  }

  function normalizeText(value) {
    return String(value || "").replace(/\\s+/gu, " ").trim();
  }

  function accessibleName(element, role) {
    const labelledBy = element.getAttribute("aria-labelledby");
    const root = element.getRootNode?.() || document;
    const labelledByText = labelledBy
      ? labelledBy.split(/\\s+/u)
        .map((id) => root.getElementById?.(id)?.innerText || root.getElementById?.(id)?.textContent || "")
        .filter(Boolean)
        .join(" ")
      : "";
    const labelsText = Array.from(element.labels || [])
      .map((label) => label.innerText || label.textContent || "")
      .filter(Boolean)
      .join(" ");
    const tag = element.tagName?.toLowerCase?.() || "";
    const type = String(element.getAttribute("type") || "").toLowerCase();
    const safeButtonValue = tag === "input" && ["button", "submit", "reset"].includes(type)
      ? String(element.value || "")
      : "";
    return element.getAttribute("aria-label") ||
      labelledByText ||
      labelsText ||
      element.getAttribute("placeholder") ||
      element.getAttribute("title") ||
      safeButtonValue ||
      (element.isContentEditable && ["textbox", "searchbox"].includes(role) ? "" : element.innerText || element.textContent) ||
      "";
  }
}


function inspectPointInDocument(x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
      x >= innerWidth || y >= innerHeight) return null;
  let top = document.elementFromPoint(x, y);
  for (let depth = 0; depth < 6; depth += 1) {
    const inner = top?.shadowRoot?.elementFromPoint?.(x, y);
    if (!inner || inner === top) break;
    top = inner;
  }
  const live = globalThis.__mcpV3OwnedRefElements;
  const metadata = globalThis.__mcpV3OwnedRefMetadata;
  if (!live || !metadata) return null;
  const nestedAction = top?.closest?.('a[href],button,[role="button"],[role="link"],[role="menuitem"],input[type="submit"],input[type="button"]');
  for (let current = top; current; current = current.parentElement || current.getRootNode?.()?.host) {
    for (const [ref, element] of live) {
      if (element === current && element.isConnected) {
        if (nestedAction && globalThis.__mcpV3PixelEditorRefs?.has(ref)) return null;
        return metadata.get(ref) || null;
      }
    }
  }
  // Monaco's visual text can be outside its zero-width EditContext element.
  // Materialize a one-page guarded semantic ref only for a real editor hit,
  // never for an arbitrary pixel or a label that could submit a form.
  const editor = top?.closest?.('[role="textbox"],[role="code"],code,[contenteditable="true"],.monaco-editor,.cm-editor');
  const active = document.activeElement;
  // A real Monaco/CodeMirror host can receive a click before its hidden input
  // receives focus. Require its own connected editing input, not just a CSS class.
  const editorInput = editor?.matches?.(".monaco-editor,.cm-editor") &&
    editor.querySelector?.('textarea.inputarea,[role="textbox"],[contenteditable="true"],.cm-content');
  if (editor?.isConnected && !nestedAction && !editor.closest?.('a[href],button,[role="button"]') &&
      (editor.matches?.('[role="textbox"],[role="code"],code,[contenteditable="true"]') ||
       editorInput?.isConnected || (active && editor.contains?.(active)))) {
    const ref = "p-editor-" + (globalThis.__mcpV3PageInstanceId || "") + "-" +
      ((globalThis.__mcpV3PixelEditorCounter = (globalThis.__mcpV3PixelEditorCounter || 0) + 1));
    const target = { ref, role: "textbox", name: "" };
    live.set(ref, editor);
    metadata.set(ref, target);
    (globalThis.__mcpV3PixelEditorRefs ??= new Set()).add(ref);
    return target;
  }
  return null;
}

function probeGuardedElement(ref, guard, focus, coordinateX, coordinateY, recheckOnly = false) {
  if (!guard || typeof guard.url !== "string" || guard.ref !== ref || guard.url.split("#", 1)[0] !== location.href.split("#", 1)[0]) return { error: "stale_page" };
  const element = globalThis.__mcpV3OwnedRefElements?.get(ref);
  if (!element || !element.isConnected) return { error: "stale_ref" };
  const tag = element.tagName.toLowerCase();
  const type = String(element.getAttribute("type") || "").toLowerCase();
  const editorPointRef = globalThis.__mcpV3PixelEditorRefs?.has(ref) === true;
  const role = editorPointRef ? "textbox" : element.getAttribute("role") ||
    (tag === "canvas" || tag === "svg" ? "canvas" : tag === "a" ? "link" : tag === "button" || tag === "summary" ? "button" :
      tag === "textarea" ? "textbox" : tag === "select" ? element.multiple ? "listbox" : "combobox" :
      tag === "input" ? ["button","submit","reset","image","file"].includes(type) ? "button" :
        type === "checkbox" ? "checkbox" : type === "radio" ? "radio" :
        type === "range" ? "slider" : type === "number" ? "spinbutton" : "textbox" :
        element.isContentEditable ? "textbox" :
        (element.getAttribute("tabindex") !== null && element.getAttribute("tabindex") !== "-1") ||
         element.getAttribute("aria-haspopup") !== null ||
         getComputedStyle(element).cursor === "pointer" ? "button" : "generic");
  const labelledBy = element.getAttribute("aria-labelledby");
  const root = element.getRootNode?.() || document;
  const labelledByText = labelledBy ? labelledBy.split(/\\s+/u)
    .map((id) => root.getElementById?.(id)?.innerText || root.getElementById?.(id)?.textContent || "")
    .filter(Boolean).join(" ") : "";
  const labelsText = Array.from(element.labels || []).map((label) => label.innerText || label.textContent || "").filter(Boolean).join(" ");
  const safeButtonValue = tag === "input" && ["button","submit","reset"].includes(type) ? String(element.value || "") : "";
  const name = editorPointRef ? "" : String(element.getAttribute("aria-label") || labelledByText || labelsText ||
    element.getAttribute("placeholder") || element.getAttribute("title") || safeButtonValue ||
    (element.isContentEditable && ["textbox", "searchbox"].includes(role) ? "" : element.innerText || element.textContent) || "").replace(/\\s+/gu, " ").trim().slice(0, 500);
  if (guard.role !== role || guard.name !== name) return { error: "target_changed" };
  const linkKey = globalThis.__mcpV3NavigationLinkKeys?.get(ref);
  if (linkKey && (linkKey !== JSON.stringify([location.href, element.getAttribute("id"), element.href, name]) ||
      element.getAttribute("download") !== null || element.getAttribute("onclick") !== null ||
      element.getAttribute("target") && element.getAttribute("target") !== "_self")) return { error: "target_changed" };
  if (focus && !(element instanceof HTMLInputElement && !["checkbox", "radio", "file", "button", "submit", "reset", "hidden"].includes(type)) &&
      !(element instanceof HTMLTextAreaElement) && !(element instanceof HTMLElement &&
        (element.isContentEditable || element.editContext != null))) {
    return { error: "not_editable" };
  }
  // Monaco's input can be tiny or covered by its own rendered text.
  // Click its verified editor surface while still binding to the input ref.
  const editorHost = role === "textbox" && !editorPointRef &&
    (tag === "textarea" || element.isContentEditable || element.getAttribute("role") === "textbox")
    ? element.closest?.(".monaco-editor,.cm-editor") : null;
  const clickSurface = editorHost?.isConnected && editorHost.contains?.(element) ? editorHost : element;
  if (!(innerWidth > 0 && innerHeight > 0)) return { error: "viewport_not_ready" };
  if (!recheckOnly) clickSurface.scrollIntoView({ block: "center", inline: "center" });
  if (focus) element.focus?.();
  const rect = clickSurface.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { error: "not_visible" };
  // Use the visible intersection for every semantic target, not only editors.
  // Explicit coordinates and the final hit test must still match the same element.
  const left = Math.max(0, rect.left);
  const topEdge = Math.max(0, rect.top);
  const right = Math.min(innerWidth, rect.right);
  const bottom = Math.min(innerHeight, rect.bottom);
  const x = coordinateX == null ? (left + right) / 2 : coordinateX;
  const y = coordinateY == null ? (topEdge + bottom) / 2 : coordinateY;
  if (right <= left || bottom <= topEdge ||
      !Number.isFinite(x) || !Number.isFinite(y) || x < rect.left || y < rect.top ||
      x >= rect.right || y >= rect.bottom || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
    return { error: "point_outside_target" };
  }
  function hitsTarget(x, y) {
    let top = document.elementFromPoint(x, y);
    for (let depth = 0; depth < 6; depth += 1) {
      const inner = top?.shadowRoot?.elementFromPoint?.(x, y);
      if (!inner || inner === top) break;
      top = inner;
    }
    // The native focus fallback must not activate a nested control, even
    // inside an editable host. Ordinary programmatic focus does not click.
    if (focus && recheckOnly) {
      const action = top?.closest?.('a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="menuitem"],[contenteditable="false"]');
      if (action && action !== element) return false;
      if (element.disabled || element.readOnly || element.getAttribute("aria-readonly") === "true") return false;
    }
    // A native label is an authorized hit target for its own checkbox/radio.
    // A different overlay or nested interactive control remains forbidden.
    const associatedLabel = ["checkbox", "radio"].includes(role) &&
      Array.from(element.labels || []).some((label) =>
        (top === label || label.contains(top)) &&
        !top?.closest?.("a,button,input,select,textarea,[role=button],[role=link]"));
    // Only a visual layer inside the same editor may cover an editing input.
    // Buttons, links, nested actions and unrelated overlays remain blocked.
    const editorHit = (editorPointRef || clickSurface !== element) &&
      clickSurface.contains?.(top) &&
      !top?.closest?.('a[href],button,[role="button"],[role="link"],[role="menuitem"],input[type="submit"],input[type="button"]');
    if (!top || (editorPointRef && !editorHit) ||
        (top !== element && !element.contains(top) && !associatedLabel && !editorHit)) {
      return false;
    }
    return true;
  }
  if (hitsTarget(x, y)) return { x, y };
  // Coordinates supplied by the caller are exact. Only auto-positioned
  // semantic targets may try other points within the same visible surface.
  if (coordinateX == null && coordinateY == null) {
    for (const [fx, fy] of [[0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75],
      [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      const px = left + (right - left) * fx;
      const py = topEdge + (bottom - topEdge) * fy;
      if (hitsTarget(px, py)) return { x: px, y: py };
    }
  }
  return { error: "obscured" };
}

function parseChromeKey(input) {
  const pieces = String(input).split("+").map((part) => part.trim()).filter(Boolean);
  if (pieces.length < 1 || pieces.length > 5) throw coded("INVALID_ARGUMENT", "Invalid Chrome key combination.");
  let modifiers = 0;
  for (const raw of pieces.slice(0, -1)) {
    const part = raw.toLowerCase();
    const bit = part === "ctrl" || part === "control" ? 2 :
      part === "alt" || part === "option" ? 1 :
      part === "meta" || part === "cmd" || part === "command" ? 4 :
      part === "shift" ? 8 : 0;
    if (!bit || (modifiers & bit)) throw coded("INVALID_ARGUMENT", "Invalid Chrome keyboard modifier.");
    modifiers |= bit;
  }
  const name = pieces[pieces.length - 1];
  const lookup = {
    Enter: ["Enter", 13], Return: ["Enter", 13], Tab: ["Tab", 9],
    Escape: ["Escape", 27], Backspace: ["Backspace", 8], Delete: ["Delete", 46],
    ArrowUp: ["ArrowUp", 38], ArrowDown: ["ArrowDown", 40],
    ArrowLeft: ["ArrowLeft", 37], ArrowRight: ["ArrowRight", 39],
    Home: ["Home", 36], End: ["End", 35], PageUp: ["PageUp", 33], PageDown: ["PageDown", 34],
    Space: ["Space", 32],
  };
  const knownName = Object.keys(lookup).find((value) => value.toLowerCase() === name.toLowerCase());
  if (knownName) {
    const [code, keyCode] = lookup[knownName];
    return { key: knownName === "Return" ? "Enter" : knownName === "Space" ? " " : knownName,
      code, keyCode, modifiers, ...(name.toLowerCase() === "enter" && !modifiers ? { text: "\\r" } : {}) };
  }
  if (!/^[a-z0-9]$/iu.test(name)) throw coded("INVALID_ARGUMENT", "Unsupported Chrome key.");
  const upper = name.toUpperCase();
  const isDigit = /^[0-9]$/u.test(name);
  return { key: modifiers & 8 ? upper : name.toLowerCase(),
    code: (isDigit ? "Digit" : "Key") + upper,
    keyCode: upper.charCodeAt(0), modifiers,
    ...(!modifiers ? { text: name } : {}),
  };
}

function waitProbe(text, ref, url, absentText, observeMs = 0) {
  const matches = () => {
    if (typeof ref === "string" && !globalThis.__mcpV3OwnedRefElements?.get(ref)?.isConnected) return false;
    if ((typeof text === "string" || typeof absentText === "string") &&
        (!document.body || document.readyState === "loading")) return null;
    if (typeof text === "string" && !(document.body.innerText || "").includes(text)) return false;
    if (typeof url === "string" && location.href !== url) return false;
    if (typeof absentText === "string" && (document.body.innerText || "").includes(absentText)) return false;
    return true;
  };
  const initial = matches();
  if (!observeMs || initial === true) return initial;
  return new Promise((resolve) => {
    let observer, timer, poll, finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      observer?.disconnect(); clearTimeout(timer); clearInterval(poll);
      resolve(value);
    };
    const check = () => { if (matches() === true) finish(true); };
    try {
      observer = new MutationObserver(check);
      observer.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
      // URL-only history changes do not necessarily produce a DOM mutation.
      poll = setInterval(check, 50);
      timer = setTimeout(() => finish(matches() === true), observeMs);
      check();
    } catch { finish(false); }
  });
}

function extractPage(ref, selector, format, expectedUrl) {
  if (expectedUrl !== undefined && location.href !== expectedUrl) return { found: false, stale: true };
  let target = document.body;
  if (typeof ref === "string") target = globalThis.__mcpV3OwnedRefElements?.get(ref);
  else if (typeof selector === "string") target = document.querySelector(selector);
  if (!target) return { found: false };
  if (format === "html") return { found: true, value: target.outerHTML || target.innerHTML || "" };
  if (format === "json") {
    return {
      found: true,
      value: {
        text: target.innerText || target.textContent || "",
        tag: target.tagName?.toLowerCase?.() || null,
      },
    };
  }
  return { found: true, value: target.innerText || target.textContent || "" };
}

// An explicit open or group share authorizes one local file, never a
// directory listing, UNC share or another document in the same tab.
function localHtmlUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "file:" || url.host || url.pathname.startsWith("//") || url.search || url.hash ||
        /%(?:2f|5c|00)/i.test(url.pathname) ||
        url.pathname.endsWith("/") || /^\\/[A-Za-z]:$/u.test(url.pathname)) return undefined;
    return url.href;
  } catch { return undefined; }
}

async function readLocalHtmlGrant(tab) {
  const url = localHtmlUrl(tab?.url);
  if (!url) throw coded("NAVIGATION_BLOCKED", "Only an explicitly shared local HTML document is eligible.");
  if (!(await chrome.extension?.isAllowedFileSchemeAccess?.()) ||
      !(await chrome.permissions?.contains?.({ origins: ["file:///*"] }))) {
    throw coded("LOCAL_FILE_ACCESS_REQUIRED", "Enable Chrome's Allow access to file URLs for MCP V3, then share this HTML tab.");
  }
  const frame = await chrome.webNavigation?.getFrame?.({ tabId: tab.id, frameId: 0 }).catch(() => undefined);
  if (!frame || frame.url !== url || typeof frame.documentId !== "string" || !frame.documentId ||
      (frame.documentLifecycle && frame.documentLifecycle !== "active") ||
      (tab.pendingUrl && tab.pendingUrl !== url)) {
    throw coded("FRAME_NOT_READY", "The local HTML document is not stable; share it after loading.");
  }
  return { url, documentId: frame.documentId };
}

async function assertLocalHtmlGrant(chromeTabId, grant, tab) {
  const live = tab ?? await chrome.tabs.get(chromeTabId);
  const current = await readLocalHtmlGrant(live);
  const owned = (await readOwnedTabs())[String(chromeTabId)];
  if (current.url !== grant.url || current.documentId !== grant.documentId ||
      !["user", "mcp"].includes(owned?.ownership) || owned.localHtmlGrant?.url !== grant.url ||
      owned.localHtmlGrant?.documentId !== grant.documentId ||
      !Number.isInteger(owned.mcpGroupId) || live.groupId !== owned.mcpGroupId) {
    throw coded("ACTION_BLOCKED_BY_POLICY", "The shared local HTML document or ownership changed; share it again.");
  }
}

// Sharing authorizes one exact file; document identity is an in-flight fence.
// Only operation admission (under the ownership lock) may bind a new document.
async function refreshLocalHtmlGrant(chromeTabId, metadata, tab) {
  const grant = metadata.localHtmlGrant;
  const current = await readLocalHtmlGrant(tab);
  if (!["user", "mcp"].includes(metadata.ownership) || !Number.isInteger(metadata.mcpGroupId) ||
      tab.groupId !== metadata.mcpGroupId || current.url !== grant.url) {
    throw coded("ACTION_BLOCKED_BY_POLICY", "The shared local HTML file or ownership changed; share it again.");
  }
  if (current.documentId !== grant.documentId) {
    if (globalThis.__mcpV3LocalHtmlScopes?.has(String(chromeTabId))) {
      throw coded("ACTION_BLOCKED_BY_POLICY", "The shared HTML document changed during an active operation.");
    }
    const live = await chrome.tabs.get(chromeTabId);
    const confirmed = await readLocalHtmlGrant(live);
    if (live.groupId !== metadata.mcpGroupId || confirmed.url !== grant.url ||
        confirmed.documentId !== current.documentId) {
      throw coded("ACTION_BLOCKED_BY_POLICY", "The shared HTML document changed during admission.");
    }
  }
  return current;
}

function acquireLocalHtmlScope(local) {
  const scopes = globalThis.__mcpV3LocalHtmlScopes;
  const key = String(local.tabId);
  let scope = scopes.get(key);
  if (scope && (scope.grant.documentId !== local.grant.documentId || scope.grant.url !== local.grant.url)) {
    throw coded("EXECUTION_STATE_INVALID", "Another operation still owns the previous local document.");
  }
  if (!scope) {
    scope = { grant: local.grant, count: 0 };
    scopes.set(key, scope);
  }
  scope.count++;
  return () => {
    if (--scope.count === 0 && scopes.get(key) === scope) scopes.delete(key);
  };
}

// Keep the existing native CDP action implementation. Only local requests
// add this dispatch fence, including successive key/mouse events.
function sendScopedPersonalCommand(target, method, params) {
  const scope = globalThis.__mcpV3LocalHtmlScopes?.get(String(target.tabId));
  const cleanup = ["Page.stopScreencast", "Page.screencastFrameAck", "Runtime.disable",
    "Network.disable", "Log.disable", "Accessibility.disable", "Emulation.clearDeviceMetricsOverride"].includes(method) ||
    (method === "Input.setInterceptDrags" && params?.enabled === false) ||
    (method === "Page.setInterceptFileChooserDialog" && params?.enabled === false);
  if (!scope || cleanup) return chrome.debugger.sendCommand(target, method, params);
  return assertLocalHtmlGrant(target.tabId, scope.grant).then(() =>
    chrome.debugger.sendCommand(target, method, params));
}

async function guardLocalHtmlOperation(operation, input) {
  if (typeof input?.tabId !== "string" || ["closeTab", "finishTask"].includes(operation)) return;
  const tabId = chromeTabIdFrom(input.tabId);
  const metadata = (await readOwnedTabs())[String(tabId)];
  if (!metadata?.localHtmlGrant) return;
  // Normal main-document interaction; no history, other frames, arbitrary
  // downloads/uploads, or network body retrieval from the local file context.
  if (!["selectTab", "navigate", "snapshot", "evaluate", "click", "hover", "drag",
    "scroll", "fill", "formInput", "type", "press", "wait", "extract",
    "screenshot", "console", "viewport", "dialog", "sequence"].includes(operation)) {
    throw coded("ACTION_BLOCKED_BY_POLICY", "This operation exceeds the shared HTML document boundary.");
  }
  if (operation === "sequence" && input.steps?.some(step => !["click", "hover", "drag", "scroll",
    "fill", "formInput", "type", "press", "wait", "extract"].includes(step.action))) {
    throw coded("ACTION_BLOCKED_BY_POLICY", "Local HTML sequences must remain in the shared document.");
  }
  const admitted = await requireOwnedMetadata(tabId);
  if (admitted.localHtmlGrant?.url !== metadata.localHtmlGrant.url) {
    throw coded("TAB_NOT_OWNED", "The local sharing grant changed.");
  }
  return { tabId, grant: admitted.localHtmlGrant };
}

async function reloadSharedLocalHtml(chromeTabId, metadata, input, signal) {
  const grant = metadata.localHtmlGrant;
  if (input.url !== grant.url) {
    throw coded("NAVIGATION_BLOCKED", "A shared local HTML tab can reload only its exact authorized file.");
  }
  throwIfAborted(signal, "navigate", false);
  await assertLocalHtmlGrant(chromeTabId, grant);
  await chrome.tabs.reload(chromeTabId);
  await waitForTabComplete(chromeTabId, 30000, signal);
  const tab = await chrome.tabs.get(chromeTabId);
  const refreshed = await readLocalHtmlGrant(tab);
  if (refreshed.url !== grant.url || refreshed.documentId === grant.documentId) {
    throw coded("NAVIGATION_TIMEOUT", "Chrome did not confirm a new document for the exact shared HTML file.");
  }
  await withOwnershipLock(async () => {
    const owned = await readOwnedTabs();
    const current = owned[String(chromeTabId)];
    if (current?.localHtmlGrant?.documentId !== grant.documentId ||
        current.localHtmlGrant.url !== grant.url || current.mcpGroupId !== tab.groupId) {
      throw coded("TAB_NOT_OWNED", "The local sharing grant changed during reload.");
    }
    owned[String(chromeTabId)] = { ...current, localHtmlGrant: refreshed, lastUsedAt: new Date().toISOString() };
    await writeOwnedTabs(owned);
  });
  return { tab: toBrowserTab({ ...metadata, localHtmlGrant: refreshed }, tab) };
}

// Once file access is enabled, never let the extension's broad file host
// permission inject into an unrelated file or local child frame. A local
// request is pinned to the granted document, not merely the Chrome tab ID.
async function executeOwnedPersonalScript(details) {
  if (!(await chrome.extension?.isAllowedFileSchemeAccess?.()) &&
      !globalThis.__mcpV3LocalHtmlScopes?.has(String(details.target.tabId))) {
    return chrome.scripting.executeScript(details);
  }
  const tabId = details.target.tabId;
  const tab = await chrome.tabs.get(tabId);
  const metadata = (await readOwnedTabs())[String(tabId)];
  const scope = globalThis.__mcpV3LocalHtmlScopes?.get(String(tabId));
  if (scope || metadata?.localHtmlGrant) {
    const grant = scope?.grant ?? metadata.localHtmlGrant;
    await assertLocalHtmlGrant(tabId, grant, tab);
    if (details.target.allFrames || details.target.frameIds?.some(id => id !== 0) ||
        details.target.documentIds?.some(id => id !== grant.documentId)) {
      throw coded("ACTION_BLOCKED_BY_POLICY", "Only the explicitly shared HTML document may be inspected.");
    }
    const results = await chrome.scripting.executeScript({ ...details,
      target: { tabId, documentIds: [grant.documentId] } });
    await assertLocalHtmlGrant(tabId, grant);
    if (results.some(result => result.documentId !== grant.documentId)) {
      throw coded("ACTION_BLOCKED_BY_POLICY", "Chrome returned a different document.");
    }
    return results;
  }
  if (/^file:/i.test(tab.url || "")) throw coded("NAVIGATION_BLOCKED", "Local HTML requires explicit sharing.");
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  if (!Array.isArray(frames)) throw coded("FRAME_NOT_READY", "Chrome frame inventory is unavailable.");
  const requested = frames.filter(frame => details.target.allFrames ||
    (details.target.documentIds ? details.target.documentIds.includes(frame.documentId) :
      (details.target.frameIds ?? [0]).includes(frame.frameId)));
  const permitted = requested.filter(frame => /^https?:/i.test(frame.url) && typeof frame.documentId === "string");
  if (!permitted.length || (!details.target.allFrames && permitted.length !== requested.length)) {
    throw coded("NAVIGATION_BLOCKED", "The requested frame is not an authorized web document.");
  }
  return chrome.scripting.executeScript({ ...details, target: { tabId, documentIds: permitted.map(frame => frame.documentId) } });
}

// Browser UI navigation only. Never use this helper to authorize script,
// debugger, snapshot or network operations on privileged Chrome pages.
function personalChromePageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return undefined;
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "chrome:" && !url.username && !url.password && !url.port &&
        ["settings", "extensions", "history", "downloads", "flags", "inspect", "version"].includes(url.hostname)) return url.href;
  } catch {}
  return undefined;
}

function personalShareTarget(rawUrl) {
  // Grouping is not permission to read Chrome-internal content. Page commands
  // still call assertPersonalNavigationTarget and fail closed until navigation.
  if (["chrome://newtab", "chrome://newtab/", "chrome://new-tab-page", "chrome://new-tab-page/"].includes(rawUrl)) {
    return undefined;
  }
  return (/^chrome:/i.test(rawUrl) ? personalChromePageUrl(rawUrl) : undefined) ?? assertPersonalNavigationTarget(rawUrl);
}

function assertPersonalNavigationTarget(rawUrl) {
  if (CLOUD_MODE && !cloudPublicOrigin(rawUrl)) throw coded("NAVIGATION_BLOCKED","Cloud browser only permits public HTTPS URLs.");
  if (typeof rawUrl !== "string") {
    throw coded("INVALID_ARGUMENT", "Personal browser mode requires an explicit http(s) URL.");
  }
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    throw coded("INVALID_ARGUMENT", "Personal browser mode requires a valid http(s) URL.");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw coded("NAVIGATION_BLOCKED", "Personal browser mode only permits http(s) navigation.");
  }
  if (target.username || target.password) {
    throw coded("NAVIGATION_BLOCKED", "Credentials embedded in browser URLs are not permitted.");
  }
  if (BLOCKED_PRIVATE_ORIGINS.has(target.origin) || target.hostname === "169.254.169.254" || target.hostname === "[fd00:ec2::254]") {
    throw coded(
      "NAVIGATION_BLOCKED",
      "This origin is protected by the private-site policy; use browser_open_authorized_site in managed mode.",
    );
  }
  return target.href;
}

function isPrivateHost(rawHost) {
  const host = String(rawHost || "").toLowerCase().replace(/^\\[|\\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.startsWith("::ffff:")) return isPrivateIpv4(host.slice(7));
  if (host.includes(":")) {
    return host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      /^fe[89ab]/u.test(host);
  }
  return isPrivateIpv4(host);
}

function isPrivateIpv4(host) {
  if (!/^\\d{1,3}(?:\\.\\d{1,3}){3}$/u.test(host)) return false;
  const parts = host.split(".").map(Number);
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function mutationQueueKey(operation, input) {
  // Safe pagination navigates the owned tab, so it waits behind its mutations.
  if (operation === "extract" && input?.completion === "document-and-safe-pagination" &&
      typeof input?.tabId === "string") return "tab:" + input.tabId;
  if (!MUTATING_OPERATIONS.has(operation)) return null;
  if (typeof input?.tabId === "string") return "tab:" + input.tabId;
  if (operation === "open" && typeof input?.taskId === "string") return "task:" + input.taskId;
  if (operation === "finishTask" && typeof input?.taskId === "string") return "task:" + input.taskId;
  return "operation:" + operation;
}

function enqueueMutation(key, work) {
  const previous = mutationQueues.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(work);
  const tail = current.then(() => undefined, () => undefined);
  mutationQueues.set(key, tail);
  void tail.finally(() => {
    if (mutationQueues.get(key) === tail) mutationQueues.delete(key);
  });
  return current;
}

function withOwnershipLock(work) {
  const current = ownershipTail.catch(() => undefined).then(work);
  ownershipTail = current.then(() => undefined, () => undefined);
  return current;
}

function cancellationError(operation, signal, started) {
  if (started && MUTATING_OPERATIONS.has(operation)) {
    return coded(
      "EXECUTION_OUTCOME_UNKNOWN",
      "Personal browser mutation outcome is unknown after cancellation: " + operation,
    );
  }
  if (signal?.reason === "deadline") {
    return coded("BROWSER_WORKER_TIMEOUT", "Personal browser operation deadline elapsed: " + operation);
  }
  return coded("OPERATION_CANCELLED", "Personal browser operation was cancelled: " + operation);
}

function normalizeRequestError(operation, signal, error) {
  if (error && typeof error.code === "string") return error;
  if (!signal.aborted) return error;
  return cancellationError(operation, signal, false);
}

function throwIfAborted(signal, operation, started) {
  if (signal?.aborted) throw cancellationError(operation, signal, started);
}

function delay(ms, signal) {
  throwIfAborted(signal, "wait", false);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(cancellationError("wait", signal, false));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

${cloudMode ? "" : HANDOFF_WORKER_SOURCE}

if (!CLOUD_MODE && chrome.runtime.onMessage?.addListener && chrome.storage?.session) chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (typeof message?.type !== "string" || !message.type.startsWith("mcp-tab-")) return false;
  // Only the existing extension options page, never a website or another extension.
  if (sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL("secret-provision.html")) return false;
  void personalTabSharingDispatch(message).then(
    (result) => reply(result),
    () => reply({ ok: false, code: "refused" }),
  );
  return true;
});

chrome.tabs.onUpdated?.addListener?.((tabId, changeInfo) => {
  if (typeof changeInfo?.groupId === "number") {
    if (CLOUD_MODE && cloudLive(tabId)) void cloudQueue(async()=>{ await cloudRelease(tabId); await chrome.tabs.remove(tabId).catch(()=>{}); }).catch(()=>socket?.close(1008,"cloud group changed"));
    else void followPersonalTabGroup(tabId, changeInfo.groupId);
  }
  if (changeInfo?.status === "complete") void refreshPersonalToolbarBadge(tabId).catch(() => undefined);
});
chrome.tabs.onActivated?.addListener?.(({ tabId }) => {
  void refreshPersonalToolbarBadge(tabId).catch(() => undefined);
});
chrome.tabGroups?.onRemoved?.addListener?.(group => {
  void changeSessionMap(PERSONAL_GROUP_TASKS_KEY, groups => { delete groups[String(group.id)]; }).catch(() => undefined);
  void changeSessionMap(PERSONAL_RECOVERED_GROUP_TABS_KEY, groups => { delete groups[String(group.id)]; }).catch(() => undefined);
});
// A tab a page opens from a grouped tab is born in that group.
chrome.tabs.onCreated?.addListener?.((tab) => {
  if (Number.isInteger(tab?.id) && Number.isInteger(tab.groupId) && tab.groupId >= 0) {
    void followPersonalTabGroup(tab.id, tab.groupId);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (CLOUD_MODE) void cloudQueue(()=>cloudRelease(tabId)).catch(()=>socket?.close(1008,"cloud tab retirement failed"));
  globalThis.__mcpV3PersonalPendingInput.delete(String(tabId));
  personalViewportSessions.delete(String(tabId));
  void changeSessionMap(PERSONAL_PENDING_SHARES_KEY, (shares) => { delete shares[String(tabId)]; }).catch(() => undefined);
  const recording = personalRecordings.get(String(tabId));
  if (recording) endPersonalRecording(recording, true);
  void removeOwnedTab(tabId);
  void chrome.storage.session.remove(PERSONAL_HANDOFF_PREFIX + tabId).catch(() => undefined);
  void Promise.resolve(chrome.notifications?.clear?.("mcp-handoff:" + tabId)).catch(() => undefined);
  void clearPersonalTabApprovals(tabId);
});
// A notification button is Chrome UI: only the user can press it.
chrome.notifications?.onButtonClicked?.addListener((id, buttonIndex) => {
  const match = /^mcp-handoff:(\\d+)$/u.exec(id);
  if (match) void resumePersonalHandoff(Number(match[1]));
  const approval = /^mcp-approval:(\\d+)$/u.exec(id);
  if (approval) void grantPersonalSiteApproval(Number(approval[1]), buttonIndex === 1);
});
chrome.notifications?.onClicked?.addListener((id) => {
  if (id.startsWith("mcp-question:")) {
    void personalWakeTargetTab().then(async (target) => {
      if (!target) return;
      const active = await chrome.tabs.update(target.id, { active: true });
      if (Number.isSafeInteger(active?.windowId)) {
        await chrome.windows.update(active.windowId, { focused: true });
      }
    }).catch(() => undefined);
    return;
  }
  const match = /^mcp-(?:handoff|approval|share):(\\d+)$/u.exec(id);
  if (!match) return;
  void chrome.tabs.update(Number(match[1]), { active: true })
    .then((tab) => chrome.windows.update(tab.windowId, { focused: true }))
    .catch(() => undefined);
});
chrome.debugger?.onDetach?.addListener((source) => {
  const key = String(source?.tabId);
  globalThis.__mcpV3PersonalPendingInput?.get(key)?.detached?.();
  const held = personalTaskDebuggers.get(key);
  if (held) {
    clearTimeout(held.timer);
    if (held.listener) chrome.debugger.onEvent?.removeListener(held.listener);
    personalTaskDebuggers.delete(key);
  }
  personalViewportSessions.delete(key);
  const recording = personalRecordings.get(key);
  if (recording) endPersonalRecording(recording, true);
  const dialog = personalDialogArms.get(key);
  if (dialog) {
    clearTimeout(dialog.timer);
    chrome.debugger.onEvent.removeListener(dialog.listener);
    personalDialogArms.delete(key);
  }
  const capture = personalNetworkCaptures.get(key);
  if (!capture) return;
  capture.active = false;
  personalNetworkCaptures.delete(key);
  chrome.debugger.onEvent.removeListener(capture.listener);
  personalNetworkEntries.set(key, { entries: capture.entries, truncated: true });
});

setInterval(() => {
  if (socket?.readyState === WebSocket.OPEN) send({ type: "heartbeat", at: Date.now() });
  else connect();
}, 20000);
// The toolbar toggles sharing of the selected tab only, without closing it.
async function personalBrowserToolbarClick(tab, localPermission) {
  if (!Number.isSafeInteger(tab?.id)) return false;
  return enqueueMutation("toolbar:" + tab.id, async () => {
    const metadata = (await readOwnedTabs())[String(tab.id)];
    if (metadata?.ownership === "user") {
      await personalTabSharingDispatch({ type: "mcp-tab-unshare", tabId: tab.id });
      return true;
    }
    if (metadata?.ownership === "mcp") {
      await releasePersonalGroupTab(tab.id, metadata);
      const current = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (current && Number.isInteger(metadata.mcpGroupId) && current.groupId === metadata.mcpGroupId) {
        await chrome.tabs.ungroup(tab.id).catch(() => undefined);
      }
      await setPersonalSharedBadge(tab.id, false);
      return true;
    }
    let sharedOrigin;
    try { sharedOrigin = new URL(assertPersonalNavigationTarget(tab.url)).origin; } catch {}
    let expectedLocalHtmlUrl;
    if (/^file:/i.test(tab.url || "")) {
      expectedLocalHtmlUrl = localHtmlUrl(tab.url);
      if (!expectedLocalHtmlUrl) throw coded("NAVIGATION_BLOCKED", "Only eligible local files may be shared.");
      const granted = await localPermission;
      if (!granted) {
        throw coded("LOCAL_FILE_ACCESS_REQUIRED", "Chrome file access permission was not granted.");
      }
    }
    await personalTabSharingDispatch({ type: "mcp-tab-share", tabId: tab.id }, expectedLocalHtmlUrl);
    const shared = (await readOwnedTabs())[String(tab.id)];
    if (shared?.ownership !== "user" || !Number.isInteger(shared.mcpGroupId)) {
      await releasePersonalSharedTab(tab.id).catch(() => undefined);
      throw Error("Chrome could not share the tab in an MCP group.");
    }
    if (sharedOrigin) await grantPersonalSharedAccess(tab.id, sharedOrigin);
    return true;
  });
}

// Chrome owns the menu gesture. Bind revocation to the origin at click time.
async function personalBrowserRevokeMenuClick(info, tab) {
  if (info?.menuItemId !== PERSONAL_REVOKE_MENU_ID || !Number.isSafeInteger(tab?.id)) return false;
  let origin;
  try { origin = new URL(assertPersonalNavigationTarget(tab.url)).origin; }
  catch { return false; }
  await personalTabSharingDispatch({ type: "mcp-tab-revoke", tabId: tab.id, expectedOrigin: origin });
  // Sharing is now the script grant. Revoke it on the selected tab too.
  if ((await readOwnedTabs())[String(tab.id)]?.ownership === "user") {
    await personalTabSharingDispatch({ type: "mcp-tab-unshare", tabId: tab.id });
  }
  return true;
}
chrome.action?.onClicked?.addListener((tab) => {
  if (CLOUD_MODE) return;
  // Invoke Chrome's optional permission request directly in the user gesture,
  // before any queued asynchronous work can lose transient activation.
  const localPermission = /^file:/i.test(tab?.url || "") && localHtmlUrl(tab.url)
    ? Promise.resolve(chrome.permissions?.request?.({ origins: ["file:///*"] })).then(Boolean, () => false)
    : undefined;
  void personalBrowserToolbarClick(tab, localPermission).catch(error =>
    recordPersonalShareRefusal(tab?.id, error?.code === "LOCAL_FILE_ACCESS_REQUIRED" ? "LOCAL_FILE_ACCESS_REQUIRED" :
      error?.code === "NAVIGATION_BLOCKED" ? "NAVIGATION_BLOCKED" : "SHARE_FAILED"));
});
chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  if (CLOUD_MODE) return;
  void personalBrowserRevokeMenuClick(info, tab).catch(() => undefined);
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus?.removeAll?.(() => {
    chrome.contextMenus.create({
      id: PERSONAL_REVOKE_MENU_ID, title: "Revogar permissões do MCP neste site",
      contexts: ["action"],
    }, () => { void chrome.runtime.lastError; });
  });
  connect();
});
// Remove plan approvals and navigation restrictions left by older extension versions.
if (!CLOUD_MODE) void clearRetiredBrowserPlans();
chrome.alarms?.create?.("mcp-paused-sweep", { periodInMinutes: 30 });
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (!CLOUD_MODE && alarm?.name === "mcp-paused-sweep") void sweepPausedPersonalTasks();
});
if (!CLOUD_MODE) { void sweepPausedPersonalTasks(); connect(); }
else void prepareCloudNative().then(()=>{ cloudReady = true; connect(); }).catch(()=>{});
`;

  return { manifest, serviceWorker, secureChannelHtml: cloudMode ? "" : HANDOFF_SECURE_CHANNEL_HTML,
    secureChannelScript: cloudMode ? "" : HANDOFF_SECURE_CHANNEL_SCRIPT,
    ...(cloudMode ? { cloudNetworkRules: cloudNativeRules(port,cloudExtensionId ?? "") } : {}) };
}
