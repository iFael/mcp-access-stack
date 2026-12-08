import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it } from "@jest/globals";
import WebSocket from "ws";
import { PersonalBrowserBridge } from "../../../src/companion/personal-browser-bridge.js";
import {
  PERSONAL_BROWSER_CAPABILITIES,
  PERSONAL_BROWSER_EXTENSION_VERSION,
  PERSONAL_BROWSER_PROTOCOL_VERSION,
} from "../../../src/companion/personal-browser-extension-assets.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("PersonalBrowserBridge", () => {
  it("routes read-only frame sequences atomically and blocks mixed mutations before dispatch", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<{ operation?: string; input?: unknown }> = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      requests.push({
        ...(request.operation ? { operation: request.operation } : {}),
        input: request.input,
      });
      if (request.operation === "snapshot") {
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId: "personal:7", url: "https://legacy.example/", content: "Legacy", refs: [] } }));
        return;
      }
      if (request.operation !== "frameSequence") return;
      if ((request.input as { phase?: string })?.phase === "preflight") {
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId: "personal:7", completed: true, steps: [{ index: 1, action: "click", completed: true,
            value: { label: "Excluir pedido", role: "button", submitLike: false } }], telemetry: { totalMs: 1 } } }));
        return;
      }
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: {
          tabId: "personal:7", completed: true,
          steps: [{ index: 0, action: "index", completed: true,
            value: { items: [], truncated: false, totalCount: 0 } },
          { index: 1, action: "assert", completed: true }],
          telemetry: { totalMs: 12, strategy: "chrome-frame-readonly", retries: 0 },
        },
      }));
    };
    extension.on("message", respond);
    try {
      const input = {
        tabId: "personal:7", steps: [
          { action: "index" as const, framePath: ["menu"], limit: 25 },
          { action: "assert" as const, framePath: ["menu"], condition: "frameReady" as const },
        ],
      };
      await expect(bridge.frameSequence(input)).resolves.toMatchObject({
        tabId: input.tabId, completed: true,
        steps: [{ action: "index" }, { action: "assert" }],
      });
      expect(requests).toEqual([{ operation: "frameSequence", input }]);
      // A missing observation is obtained internally, but destructive input
      // must still be stopped before execution.
      await expect(bridge.frameSequence({ tabId: input.tabId, steps: [
        { action: "index", framePath: ["menu"] },
        { action: "click", framePath: ["menu"], locator: { selector: "#delete" } },
      ] })).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      expect(requests.map((request) => request.operation)).toEqual(["frameSequence", "snapshot", "frameSequence"]);
      expect(requests[2]?.input).toMatchObject({ phase: "preflight", guard: { url: "https://legacy.example/" } });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("preflights legacy frame mutations and binds every dangerous target before consuming a confirmation", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const requests: Array<Record<string, unknown>> = [];
    let targets = [
      { index: 1, label: "Excluir pedido", role: "button", submitLike: false },
      { index: 2, label: "keyboard:Enter", role: "keyboard", submitLike: true },
    ];
    const respond = (data: WebSocket.RawData) => {
      const req = JSON.parse(data.toString()) as WireMessage;
      if (req.type !== "request") return;
      const input = req.input as Record<string, unknown>;
      let result: unknown = { tabId, url: "https://legacy.example/", content: "Legacy", refs: [] };
      if (req.operation === "frameSequence") {
        requests.push(input);
        result = input.phase === "preflight"
          ? { tabId, completed: true, steps: targets.map(({ index, ...value }) => ({
            index, action: index === 1 ? "click" : "press", completed: true, value,
            strategy: "chrome-frame-preflight" })),
          telemetry: { totalMs: 1, strategy: "chrome-frame-preflight", retries: 0 } }
          : { tabId, completed: true, steps: [0, 1, 2].map((index) => ({
            index, action: ["fill", "click", "press"][index], completed: true })),
          telemetry: { totalMs: 3, strategy: "chrome-frame-native-input", retries: 0 } };
      }
      extension.send(JSON.stringify({ type: "response", id: req.id, ok: true, result }));
    };
    extension.on("message", respond);
    const confirmationOf = async (promise: Promise<unknown>): Promise<string> => {
      try {
        await promise;
      } catch (error) {
        const typed = error as { code: string; message: string };
        expect(typed.code).toBe("ACTION_REQUIRES_CONFIRMATION");
        return JSON.parse(typed.message.slice(typed.message.indexOf("{"))).confirmationId as string;
      }
      throw new Error("Expected a confirmation request.");
    };
    try {
      await bridge.snapshot({ tabId });
      const fill = { action: "fill" as const, framePath: ["main"], locator: { name: "pedido" }, value: "42" };
      const click = { action: "click" as const, framePath: ["main"], locator: { selector: "#excluir" } };
      const press = { action: "press" as const, framePath: ["main"], key: "Enter" };
      const steps = [fill, click, press];
      const first = await confirmationOf(bridge.frameSequence({ tabId, steps }));
      expect(requests.map((request) => request.phase)).toEqual(["preflight"]);
      expect(requests[0]).toMatchObject({ guard: { url: "https://legacy.example/" } });
      // A later missing confirmation must not consume the earlier one.
      const second = await confirmationOf(bridge.frameSequence({ tabId, steps: [
        fill, { ...click, confirmationId: first }, press,
      ] }));
      expect(second).not.toBe(first);
      const confirmed = [fill, { ...click, confirmationId: first }, { ...press, confirmationId: second }];
      await expect(bridge.frameSequence({ tabId, steps: confirmed })).resolves.toMatchObject({
        completed: true, steps: [{ action: "fill" }, { action: "click" }, { action: "press" }],
      });
      expect(requests.map((request) => request.phase))
        .toEqual(["preflight", "preflight", "preflight", "execute"]);
      expect(requests[3]).toMatchObject({ phase: "execute", expectedTargets: targets });
      // Confirmations are single use.
      await expect(bridge.frameSequence({ tabId, steps: confirmed }))
        .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      // A preflight that omits a click step cannot be used to skip confirmation.
      targets = [targets[1]!];
      await expect(bridge.frameSequence({ tabId, steps }))
        .rejects.toMatchObject({ code: "RELAY_PROTOCOL_ERROR" });
      expect(requests.filter((request) => request.phase === "execute")).toHaveLength(1);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("routes legacy menu paths with a page guard and one confirmation for dangerous labels", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const sent: Array<Record<string, unknown>> = [];
    const observedOperations: string[] = [];
    const respond = (data: WebSocket.RawData) => {
      const req = JSON.parse(data.toString()) as WireMessage;
      if (req.type !== "request") return;
      observedOperations.push(req.operation ?? "");
      const input = req.input as { path?: string[] };
      let result: unknown = { tabId, url: "https://legacy.example/", content: "Legacy", refs: [] };
      if (req.operation === "navigatePath") {
        sent.push(req.input as Record<string, unknown>);
        result = { tabId, completed: true, path: input.path,
          resolved: (input.path ?? []).map((label, level) => ({ level, label, ref: `lpath_${level}`,
            selector: `a:text=${label}`, strategy: "chrome-frame-native-input", framePath: ["menu"] })),
          destinationReady: true, cache: { hit: false, revalidated: false, invalidated: false },
          telemetry: { totalMs: 4, strategy: "chrome-frame-native-input", retries: 0 } };
      }
      extension.send(JSON.stringify({ type: "response", id: req.id, ok: true, result }));
    };
    extension.on("message", respond);
    try {
      const route = { tabId, path: ["Cadastros", "Clientes"], sourceFramePath: ["menu"] };
      await expect(bridge.navigatePath(route)).resolves.toMatchObject({ completed: true });
      expect(observedOperations).toEqual(["snapshot", "navigatePath", "snapshot"]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ authorized: false, guard: { url: "https://legacy.example/" } });
      const danger = { tabId, path: ["Pedidos", "Excluir pedido"], sourceFramePath: ["menu"] };
      let confirmationId = "";
      try {
        await bridge.navigatePath(danger);
      } catch (error) {
        const typed = error as { code: string; message: string };
        expect(typed.code).toBe("ACTION_REQUIRES_CONFIRMATION");
        const parsed = JSON.parse(typed.message.slice(typed.message.indexOf("{")));
        expect(parsed).toMatchObject({ category: "delete-or-cancel", action: "legacy-navigate-path",
          target: "menu|Pedidos > Excluir pedido" });
        confirmationId = parsed.confirmationId;
      }
      expect(sent).toHaveLength(1);
      await expect(bridge.navigatePath({ ...danger, confirmationId })).resolves.toMatchObject({ completed: true });
      expect(sent[1]).toMatchObject({ authorized: true });
      await expect(bridge.navigatePath({ ...danger, confirmationId }))
        .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("refuses legacy frame mutations when the extension lacks the mutation capability", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port });
    const workerSource = await readFile(
      path.join(root, "browser", "personal-extension", "service-worker.js"), "utf8");
    const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)?.[1] ?? "";
    const extension = await connectExtension(port, token,
      PERSONAL_BROWSER_CAPABILITIES.filter((capability) => capability !== "frameSequenceMutationsV1"));
    const operations: string[] = [];
    extension.on("message", (data: WebSocket.RawData) => {
      const req = JSON.parse(data.toString()) as WireMessage;
      if (req.type === "request" && req.operation) operations.push(req.operation);
    });
    try {
      await expect(bridge.frameSequence({ tabId: "personal:7", steps: [
        { action: "click", locator: { selector: "#go" } },
      ] })).rejects.toMatchObject({ code: "BROWSER_CAPABILITY_UNSUPPORTED" });
      expect(operations).toEqual([]);
    } finally {
      extension.close();
      await bridge.close();
    }
  });

  it("binds physical canvas drags to fresh screenshot evidence and a one-use confirmation", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const sent: Array<Record<string, unknown>> = [];
    const respond = (data: WebSocket.RawData) => {
      const req = JSON.parse(data.toString()) as WireMessage;
      if (req.type !== "request") return;
      const result = req.operation === "snapshot"
        ? { tabId, url: "https://example.com/", content: "Map canvas", refs: [] }
        : req.operation === "screenshot"
          ? { tabId, path: "/private/s.png", mimeType: "image/png",
            contentBase64: "aGVsbG8=", sizeBytes: 5 }
          : { tabId, completed: true };
      if (req.operation === "drag") sent.push(req.input as Record<string, unknown>);
      extension.send(JSON.stringify({ type: "response", id: req.id, ok: true, result }));
    };
    extension.on("message", respond);
    try {
      const input = { tabId, from: { x: 110, y: 120 },
        to: { x: 240, y: 260 }, steps: 8 };
      await expect(bridge.drag(input))
        .rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
      await bridge.screenshot({ tabId });
      let confirmationId = "";
      try { await bridge.drag(input); }
      catch (error) {
        const typed = error as { code: string; message: string };
        expect(typed.code).toBe("ACTION_REQUIRES_CONFIRMATION");
        confirmationId = JSON.parse(typed.message.slice(typed.message.indexOf("{"))).confirmationId;
      }
      expect(confirmationId).toBeTruthy();
      expect(sent).toHaveLength(0);
      await expect(bridge.drag({ ...input, confirmationId }))
        .resolves.toMatchObject({ completed: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ from: input.from, to: input.to,
        fromGuard: { url: "https://example.com/", pixel: true, x: 110, y: 120 },
        toGuard: { url: "https://example.com/", pixel: true, x: 240, y: 260 } });
      await expect(bridge.drag({ ...input, confirmationId }))
        .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      expect(sent).toHaveLength(1);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("returns an exact pixel drag confirmation to the agent without Chrome UI", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge(undefined, PERSONAL_BROWSER_CAPABILITIES);
    const tabId = "personal:7";
    const prompts: WireMessage[] = [];
    const dispatched: WireMessage[] = [];
    let approve = true;
    const handler = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type === "one-use-confirmation-request") {
        prompts.push(message);
        extension.send(JSON.stringify({ type: "one-use-confirmation-result",
          id: message.id, tabId, approved: approve }));
        return;
      }
      if (message.type !== "request") return;
      const result = message.operation === "snapshot"
        ? { tabId, url: "https://example.com/", content: "Drag test", refs: [] }
        : message.operation === "screenshot"
          ? { tabId, path: "/private/drag.png", sizeBytes: 5,
              mimeType: "image/png", contentBase64: "aGVsbG8=" }
          : { tabId, completed: true };
      if (message.operation === "drag") dispatched.push(message);
      extension.send(JSON.stringify({ type: "response", id: message.id, ok: true, result }));
    };
    extension.on("message", handler);
    try {
      const input = { tabId, from: { x: 110, y: 120 }, to: { x: 240, y: 260 } };
      await bridge.snapshot({ tabId });
      await bridge.screenshot({ tabId });
      const error = await bridge.drag(input).catch((error: Error) => error);
      expect(error).toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      const { confirmationId } = JSON.parse((error as Error).message.slice("Confirmation required: ".length));
      expect(prompts).toHaveLength(0);
      expect(dispatched).toHaveLength(0);
      await expect(bridge.drag({ ...input, confirmationId })).resolves.toMatchObject({ completed: true });
      expect(dispatched).toHaveLength(1);
    } finally {
      extension.off("message", handler);
      await close();
    }
  });

  it("requires fresh screenshot and single-use confirmation before a pixel-only canvas click", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const dispatched: Array<Record<string, unknown>> = [];
    const handler = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type !== "request") return;
      const result = message.operation === "snapshot"
        ? { tabId, url: "https://example.com/", content: "Canvas drawing",
            refs: [], pointTarget: undefined }
        : message.operation === "screenshot"
          ? { tabId, path: "/private/screen.png", sizeBytes: 5,
              mimeType: "image/png", contentBase64: "aGVsbG8=" }
          : { tabId, completed: true };
      if (message.operation === "click") dispatched.push(message.input as Record<string, unknown>);
      extension.send(JSON.stringify({ type: "response", id: message.id, ok: true, result }));
    };
    extension.on("message", handler);
    try {
      await expect(bridge.click({ tabId, x: 190, y: 120 }))
        .rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
      await bridge.screenshot({ tabId });
      let confirmationId = "";
      try {
        await bridge.click({ tabId, x: 190, y: 120, button: "right" });
      } catch (error) {
        const typed = error as { code: string; message: string };
        expect(typed.code).toBe("ACTION_REQUIRES_CONFIRMATION");
        confirmationId = JSON.parse(typed.message.slice(typed.message.indexOf("{"))).confirmationId;
      }
      expect(confirmationId).toBeTruthy();
      expect(dispatched).toHaveLength(0);
      await expect(bridge.click({ tabId, x: 190, y: 120,
        button: "right", confirmationId })).resolves.toMatchObject({ completed: true });
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({ tabId, x: 190, y: 120,
        button: "right", guard: { url: "https://example.com/", pixel: true, x: 190, y: 120 } });
      await expect(bridge.click({ tabId, x: 190, y: 120,
        button: "right", confirmationId })).rejects.toMatchObject({
          code: "BROWSER_CONFIRMATION_INVALID",
        });
      expect(dispatched).toHaveLength(1);
    } finally {
      extension.off("message", handler);
      await close();
    }
  });

  it("routes legacy page profiles and frame DOM indices only through the authenticated owned-tab Chrome bridge", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const received: Array<{ operation?: string; input?: unknown }> = [];
    const reply = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type !== "request") return;
      received.push({ ...(message.operation ? { operation: message.operation } : {}),
        input: message.input });
      const result = message.operation === "profilePage"
        ? { tabId: "personal:7", profile: "legacy-frames", signals: {
          frames: 1, nestedFrames: 0, layoutTables: 0, inlineHandlers: 0,
          hashLinks: 0, targetedNavigation: 0, postForms: 0,
        }, pageSignature: "12345678", frameGraphSignature: "87654321",
        frames: [{ path: ["menu"], name: "menu", index: 0, status: "ready",
          signature: "11223344", children: [] }], telemetry: { totalMs: 1 } }
        : { tabId: "personal:7", framePath: ["menu"], pageSignature: "12345678",
            frameGraphSignature: "87654321", offset: 0, truncated: false,
            totalCount: 1, items: [{ ref: "lref_12345678", tag: "button", id: "save",
              text: "Save", visible: true, enabled: true, selector: "#save",
              framePath: ["menu"], ancestors: [] }], telemetry: { totalMs: 1 } };
      extension.send(JSON.stringify({ type: "response", id: message.id, ok: true, result }));
    };
    extension.on("message", reply);
    try {
      const profile = await bridge.profilePage({ tabId: "personal:7", maxDepth: 4 });
      expect(profile).toMatchObject({ profile: "legacy-frames",
        frames: [{ path: ["menu"] }] });
      const index = await bridge.domIndex({ tabId: "personal:7",
        framePath: ["menu"], visibleOnly: true });
      expect(index).toMatchObject({ items: [{ ref: "lref_12345678" }] });
      expect(received).toEqual([
        { operation: "profilePage", input: { tabId: "personal:7", maxDepth: 4 } },
        { operation: "domIndex", input: {
          tabId: "personal:7", framePath: ["menu"], visibleOnly: true,
        } },
      ]);
    } finally {
      extension.off("message", reply);
      await close();
    }
  });

  it("routes named-frame extraction only through the authenticated personal Chrome extension", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const captured: Array<{ operation?: string; input: unknown }> = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      captured.push({ ...(request.operation ? { operation: request.operation } : {}), input: request.input });
      extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", frame: "Corpo do conteúdo", format: "text",
          value: "Scoped content" } }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.frameExtract({ tabId: "personal:7", frame: "Corpo do conteúdo" }))
        .resolves.toMatchObject({ tabId: "personal:7", frame: "Corpo do conteúdo", value: "Scoped content" });
      expect(captured).toEqual([{ operation: "frameExtract",
        input: { tabId: "personal:7", frame: "Corpo do conteúdo" } }]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("guards direct-frame click/fill with the previously observed owned parent URL", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const forwarded: Array<{ operation: string; input: Record<string, unknown> }> = [];
    try {
      await primeReference(bridge, extension, tabId);
      const respond = (data: WebSocket.RawData) => {
        const request = JSON.parse(data.toString()) as WireMessage;
        if (request.type !== "request" || !request.operation) return;
        if (request.operation === "snapshot") {
          extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
            result: { tabId, url: "https://example.com/", content: "Frame content", refs: [], pageInstanceId: "frame-state" } }));
          return;
        }
        if (!["frameClick", "frameFill"].includes(request.operation)) return;
        forwarded.push({ operation: request.operation, input: request.input as Record<string, unknown> });
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId, completed: true } }));
      };
      extension.on("message", respond);
      try {
        await expect(bridge.frameClick({ tabId, frame: "details", selector: "#save" }))
          .resolves.toMatchObject({ tabId, completed: true, state: { kind: "full", snapshot: "Frame content" } });
        await expect(bridge.frameFill({ tabId, frame: "details", selector: "#title", value: "Draft" }))
          .resolves.toMatchObject({ tabId, completed: true, state: { kind: "full", snapshot: "Frame content" } });
        expect(forwarded).toEqual([
          { operation: "frameClick", input: { tabId, frame: "details", selector: "#save",
            guard: { url: "https://example.com/" } } },
          { operation: "frameFill", input: { tabId, frame: "details", selector: "#title",
            value: "Draft", guard: { url: "https://example.com/" } } },
        ]);
      } finally {
        extension.off("message", respond);
      }
    } finally {
      await close();
    }
  });

  it("routes the owned-tab viewport preset and reset without altering unrelated Chrome tabs", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<{ operation?: string; input: unknown }> = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      requests.push({ ...(request.operation ? { operation: request.operation } : {}), input: request.input });
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", width: 375, height: 812, deviceScaleFactor: 3,
          mobile: true, touch: true, colorScheme: "dark", emulated: true,
          userAgent: "Mozilla/5.0 Chrome/155.0.0.0 Mobile Safari/537.36" },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.viewport({ tabId: "personal:7", preset: "mobile", colorScheme: "dark" }))
        .resolves.toMatchObject({ tabId: "personal:7", width: 375, mobile: true, emulated: true });
      expect(requests).toEqual([{
        operation: "viewport", input: { tabId: "personal:7", preset: "mobile", colorScheme: "dark" },
      }]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("reads a dialog and dismisses only the exact observed message", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const actions: string[] = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      actions.push((request.input as { action?: string }).action ?? "");
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", state: (request.input as { action?: string } | undefined)?.action === "inspect" ? "open" : "idle",
          ...((request.input as { action?: string } | undefined)?.action === "inspect" ? {
            dialogType: "confirm", message: "Continue?",
            expiresAt: "2026-10-20T12:00:30.000Z",
          } : {}) },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.dialog({ tabId: "personal:7", action: "respond",
        response: "dismiss", expectedMessage: "Continue?" }))
        .resolves.toMatchObject({ state: "idle" });
      expect(actions).toEqual(["inspect", "respond"]);
      await expect(bridge.dialog({ tabId: "personal:7", action: "respond",
        response: "dismiss", expectedMessage: "Changed?" }))
        .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      expect(actions).toEqual(["inspect", "respond", "inspect"]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("moves one owned Chrome download into private storage and rejects paths outside its one-time staging scope", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const stagingRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-download-staging-"));
    temporaryRoots.push(stagingRoot);
    let stagedPath = "";
    let unsafe = false;
    try {
      await primeReference(bridge, extension, tabId);
      const responder = async (data: WebSocket.RawData) => {
        const request = JSON.parse(data.toString()) as WireMessage;
        if (request.type !== "request" || request.operation !== "download") return;
        const input = request.input as { runId: string; guard: { url: string } };
        expect(input.guard.url).toBe("https://example.com/");
        const directory = path.join(stagingRoot, "MCP-V3-Staging", input.runId);
        await mkdir(directory, { recursive: true });
        stagedPath = unsafe ? path.join(stagingRoot, "unsafe.txt") : path.join(directory, "report.txt");
        await writeFile(stagedPath, "hello");
        extension.send(JSON.stringify({
          type: "response", id: request.id, ok: true,
          result: { tabId, path: stagedPath, suggestedFilename: "report.txt", sizeBytes: 5 },
        }));
      };
      extension.on("message", responder);
      try {
        const result = await bridge.download({ tabId, url: "https://example.com/report.txt" });
        expect(result.path).toContain("personal-artifacts");
        expect(result.path).toContain("downloads");
        expect(result.sizeBytes).toBe(5);
        expect((await readFile(result.path)).toString()).toBe("hello");
        await expect(readFile(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
        unsafe = true;
        await expect(bridge.download({ tabId, url: "https://example.com/other.txt" }))
          .rejects.toMatchObject({ code: "RELAY_PROTOCOL_ERROR" });
      } finally {
        extension.off("message", responder);
      }
    } finally {
      await close();
    }
  });

  it("stages authorized Chrome uploads privately and keeps the bytes until the tab closes", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    let stagePath = "";
    try {
      await primeReference(bridge, extension, tabId);
      const input = { tabId, selector: "input[type=file]",
        files: [{ name: "receipt.pdf", contentBase64: "aGVsbG8=" }] };
      let confirmationId = "";
      try {
        await bridge.upload(input);
      } catch (error) {
        const typed = error as { code: string; message: string };
        expect(typed.code).toBe("ACTION_REQUIRES_CONFIRMATION");
        confirmationId = JSON.parse(typed.message.slice(typed.message.indexOf("{"))).confirmationId;
        expect(typed.message).not.toContain("aGVsbG8");
      }
      expect(confirmationId).toBeTruthy();
      const reply = async (data: WebSocket.RawData) => {
        const request = JSON.parse(data.toString()) as WireMessage;
        if (request.type === "request" && request.operation === "closeTab") {
          extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
            result: { tabId, completed: true } }));
          return;
        }
        if (request.type !== "request" || request.operation !== "upload") return;
        const info = request.input as { files: Array<{ name: string; path: string }>;
          guard: { url: string }; totalBytes: number };
        stagePath = info.files[0]!.path;
        expect(info.guard.url).toBe("https://example.com/");
        expect(stagePath).toContain("personal-artifacts");
        expect(stagePath).toContain("uploads");
        expect((await readFile(stagePath)).toString()).toBe("hello");
        extension.send(JSON.stringify({
          type: "response", id: request.id, ok: true,
          result: { tabId, completed: true, fileCount: 1, totalBytes: info.totalBytes },
        }));
      };
      extension.on("message", reply);
      try {
        await expect(bridge.upload({ ...input, confirmationId })).resolves.toEqual({
          tabId, completed: true, fileCount: 1, totalBytes: 5,
        });
        // The page may read the selected or dropped file later, e.g. on submit.
        expect((await readFile(stagePath)).toString()).toBe("hello");
        await bridge.closeTab({ tabId });
        await expect(readFile(stagePath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        extension.off("message", reply);
      }
    } finally {
      await close();
    }
  });

  it("does not accept obsolete task plan scopes as authorization", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    try {
      await primeReference(bridge, extension, "personal:7");
      const script = { tabId: "personal:7", function: "() => document.title" };
      extension.send(JSON.stringify({ type: "site-approvals", grants: [], autoSites: [],
        taskScopes: [{ taskId: "task-1", domains: ["example.com"], actions: ["evaluate"] }] }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
    } finally {
      await close();
    }
  });

  it("returns script confirmations without Chrome UI and honors existing scoped grants", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request" || request.operation !== "evaluate") return;
      extension.send(JSON.stringify({ type: "response", id: request.id, ok: true, result: { tabId, value: "Example" } }));
    };
    try {
      await primeReference(bridge, extension, tabId);
      const script = { tabId, function: "() => document.title" };
      const prompts: WireMessage[] = [];
      extension.on("message", (data) => {
        const message = JSON.parse(data.toString()) as WireMessage;
        if (message.type === "site-approval-request") prompts.push(message);
      });
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      await settle();
      expect(prompts).toEqual([]);
      extension.on("message", respond);
      // A report granting a category that is never approvable per site, or a grant bound to
      // no task and no tab (or to both), is ignored as a whole.
      for (const invalid of [
        { origin: "https://example.com", category: "delete-or-cancel", tabId },
        { origin: "https://example.com", category: "execute-script" },
        { origin: "https://example.com", category: "execute-script", tabId, taskId: "t1" },
      ]) {
        extension.send(JSON.stringify({ type: "site-approvals", autoSites: [], grants: [
          { origin: "https://example.com", category: "execute-script", tabId }, invalid,
        ] }));
        await settle();
        await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      }
      extension.send(JSON.stringify({ type: "site-approvals", autoSites: [], grants: [
        { origin: "https://example.com", category: "execute-script", tabId }] }));
      await settle();
      await expect(bridge.evaluate(script)).resolves.toEqual({ tabId, value: "Example" });
      extension.send(JSON.stringify({ type: "site-approvals", grants: [], autoSites: [] }));
      await settle();
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      extension.send(JSON.stringify({ type: "site-approvals", grants: [], autoSites: ["example.com"] }));
      await settle();
      await expect(bridge.evaluate(script)).resolves.toEqual({ tabId, value: "Example" });
      extension.send(JSON.stringify({ type: "site-approvals", grants: [], autoSites: [] }));
      await settle();
      // A forged or off-origin remembered JavaScript grant cannot authorize execution.
      for (const origin of ["http://example.com", "https://example.com/path", "https://other.example.com"]) {
        extension.send(JSON.stringify({
          type: "site-approvals", grants: [], autoSites: [], permanentScriptOrigins: [origin],
        }));
        await settle();
        await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      }
      extension.send(JSON.stringify({
        type: "site-approvals", grants: [], autoSites: [], permanentScriptOrigins: ["https://example.com"],
      }));
      await settle();
      await expect(bridge.evaluate(script)).resolves.toEqual({ tabId, value: "Example" });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("authorizes JavaScript from fresh authenticated shared-tab inventory and revokes it when the tab leaves", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge(undefined, PERSONAL_BROWSER_CAPABILITIES);
    const tabId = "personal:7";
    const script = { tabId, function: "() => document.title" };
    let ownership: "user" | "mcp" | undefined = "user";
    let calls = 0;
    let url: string | undefined = "http://localhost:3000/";
    let requestedUrl: string | undefined = url;
    const reply = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type !== "request") return;
      let result: unknown;
      if (message.operation === "tabs") result = { tabs: ownership ? [{
        tabId, url, requestedUrl, ownership, taskId: "t1", purpose: "Development",
        reusable: false, protected: true, sticky: false,
        createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString(),
      }] : [] };
      else if (message.operation === "evaluate") {
        calls++;
        expect((message.input as { guard: { url: string } }).guard.url).toBe(url);
        result = { tabId, value: "Development" };
      } else return;
      extension.send(JSON.stringify({ type: "response", id: message.id, ok: true, result }));
    };
    extension.on("message", reply);
    try {
      await expect(bridge.evaluate(script)).resolves.toEqual({ tabId, value: "Development" });
      url = "http://192.168.1.2:3000/";
      await expect(bridge.evaluate(script)).resolves.toEqual({ tabId, value: "Development" });
      ownership = "mcp";
      // Redirects must not silently extend an explicit development grant.
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      for (const origin of ["http://localhost:3000", "http://127.0.0.1:54064",
        "http://[::1]:3000", "http://192.168.1.2:3000", "http://10.0.0.2:3000", "http://172.16.0.2:3000"]) {
        requestedUrl = origin + "/";
        url = origin + "/preview";
        await expect(bridge.evaluate(script)).resolves.toEqual({ tabId, value: "Development" });
      }
      for (const origin of ["https://example.com", "https://localhost.example.com", "http://169.254.169.254",
        "http://172.32.0.1", "https://127.0.0.1.example.com"]) {
        requestedUrl = url = origin + "/";
        await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      }
      // Optional inventory URLs are not evidence of an authorized origin.
      url = "http://localhost:3000/preview";
      requestedUrl = undefined;
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      requestedUrl = "http://localhost:3000/";
      url = undefined;
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      ownership = undefined;
      await expect(bridge.evaluate(script)).rejects.toMatchObject({ code: "TAB_NOT_OWNED" });
      expect(calls).toBe(8);
    } finally {
      extension.off("message", reply);
      await close();
    }
  });

  it("binds drop zone uploads to their ref and drops staged bytes on failure or shutdown", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const staged: string[] = [];
    let fail = true;
    const reply = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request" || request.operation !== "upload") return;
      const info = request.input as { files: Array<{ path: string }>; dropRef?: string; guard: { ref?: string } };
      expect(info.dropRef).toBe("zone");
      expect(info.guard.ref).toBe("zone");
      staged.push(info.files[0]!.path);
      extension.send(JSON.stringify(fail
        ? { type: "response", id: request.id, ok: false,
            error: { code: "BROWSER_CONFIRMATION_INVALID", message: "Drop zone is stale or obscured." } }
        : { type: "response", id: request.id, ok: true,
            result: { tabId, completed: true, fileCount: 1, totalBytes: 5 } }));
    };
    try {
      await primeReference(bridge, extension, tabId, "zone");
      const input = { tabId, dropRef: "zone", files: [{ name: "nota.txt", contentBase64: "aGVsbG8=" }] };
      const confirm = async () => {
        try {
          await bridge.upload(input);
        } catch (error) {
          const typed = error as { code: string; message: string };
          expect(typed.code).toBe("ACTION_REQUIRES_CONFIRMATION");
          return JSON.parse(typed.message.slice(typed.message.indexOf("{"))).confirmationId as string;
        }
        throw new Error("Drop zone upload ran without confirmation.");
      };
      const forInput = await confirm();
      await expect(bridge.upload({ ...input, dropRef: undefined, selector: "input[type=file]",
        confirmationId: forInput } as never)).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      extension.on("message", reply);
      await expect(bridge.upload({ ...input, confirmationId: await confirm() }))
        .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      await expect(readFile(staged[0]!)).rejects.toMatchObject({ code: "ENOENT" });
      fail = false;
      await expect(bridge.upload({ ...input, confirmationId: await confirm() }))
        .resolves.toMatchObject({ completed: true });
      expect((await readFile(staged[1]!)).toString()).toBe("hello");
    } finally {
      extension.off("message", reply);
      await close();
    }
    await expect(readFile(staged[1]!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uploads only screenshots this session captured, by path", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    const delivered: string[] = [];
    const reply = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request" || !request.id) return;
      if (request.operation === "screenshot") {
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId, path: "personal://screenshot/x.jpg", sizeBytes: 3, mimeType: "image/jpeg", contentBase64: "YWJj" } }));
      } else if (request.operation === "upload") {
        const info = request.input as { files: Array<{ name: string; path: string }>; totalBytes: number };
        delivered.push(info.files[0]!.name);
        void readFile(info.files[0]!.path).then((bytes) => extension.send(JSON.stringify({
          type: "response", id: request.id, ok: true,
          result: { tabId, completed: true, fileCount: 1, totalBytes: bytes.length },
        })));
      }
    };
    try {
      await primeReference(bridge, extension, tabId, "zone");
      extension.on("message", reply);
      const shot = await bridge.screenshot({ tabId });
      const upload = async (files: Array<Record<string, string>>) => {
        const input = { tabId, dropRef: "zone", files } as never;
        try {
          return await bridge.upload(input);
        } catch (error) {
          const typed = error as { code: string; message: string };
          if (typed.code !== "ACTION_REQUIRES_CONFIRMATION") throw error;
          const confirmationId = JSON.parse(typed.message.slice(typed.message.indexOf("{"))).confirmationId as string;
          return bridge.upload({ ...(input as object), confirmationId } as never);
        }
      };
      await expect(upload([{ name: "tela.jpg", screenshotPath: shot.path }]))
        .resolves.toMatchObject({ completed: true, totalBytes: 3 });
      expect(delivered).toEqual(["tela.jpg"]);
      await expect(upload([{ name: "tela.png", screenshotPath: shot.path }]))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(shot.path).toMatch(/^personal:\/\/screenshot\/[0-9a-f-]{36}\.jpg$/u);
      const outsider = shot.path.replace(/[^/]+$/u, "planted.jpg");
      await expect(upload([{ name: "planted.jpg", screenshotPath: outsider }]))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(upload([{ name: "hosts.jpg", screenshotPath: "/etc/hosts" }]))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(delivered).toEqual(["tela.jpg"]);
    } finally {
      extension.off("message", reply);
      await close();
    }
  });

  it("sweeps staged uploads past retention left by an earlier companion", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const uploads = path.join(root, "browser", "personal-artifacts", "uploads");
    const stale = path.join(uploads, "staged-old");
    const fresh = path.join(uploads, "staged-new");
    await mkdir(stale, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const old = new Date(Date.now() - 31 * 60 * 1_000);
    await utimes(stale, old, old);
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port: await reservePort() });
    try {
      await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(fresh)).resolves.toBeTruthy();
    } finally {
      await bridge.close();
    }
  });

  it("materializes a final screenshot after a sequence and keeps transport base64 out of the result", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const seen: string[] = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      if (request.operation) seen.push(request.operation);
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: request.operation === "sequence"
          ? { tabId: "personal:7", completed: true,
              steps: [{ index: 0, action: "wait", completed: true, durationMs: 5 }],
              actionSummary: [{ index: 0, action: "wait", durationMs: 5 }] }
          : { tabId: "personal:7", path: "/runtime/staged.png", sizeBytes: 5,
              mimeType: "image/png", contentBase64: "aGVsbG8=" },
      }));
    };
    extension.on("message", respond);
    try {
      const result = await bridge.sequence({ tabId: "personal:7",
        steps: [{ action: "wait", timeoutMs: 5 }], finalScreenshot: true });
      expect(seen).toEqual(["sequence", "screenshot"]);
      expect(result).toMatchObject({ completed: true, screenshot: { sizeBytes: 5,
        path: expect.stringMatching(/^personal:\/\/screenshot\/[0-9a-f-]{36}\.png$/u) } });
      expect(JSON.stringify(result)).not.toContain("aGVsbG8");
      expect(result.actionSummary).toHaveLength(1);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("routes select_tab to the owned Chrome extension without touching other tabs", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<{ operation?: string; input: unknown }> = [];
    const handle = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      requests.push({ ...(request.operation ? { operation: request.operation } : {}), input: request.input });
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tab: {
          tabId: "personal:7", url: "https://example.test/",
          ownership: "mcp", lifecycle: "task-scoped", taskId: "task-1",
          purpose: "test", reusable: false, protected: false, sticky: false,
          createdAt: "2026-10-20T10:00:00.000Z", lastUsedAt: "2026-10-20T10:00:00.000Z",
        } },
      }));
    };
    extension.on("message", handle);
    try {
      await expect(bridge.selectTab({ tabId: "personal:7" }))
        .resolves.toMatchObject({ tab: { tabId: "personal:7" } });
      expect(requests).toEqual([{ operation: "selectTab", input: { tabId: "personal:7" } }]);
    } finally {
      extension.off("message", handle);
      await close();
    }
  });

  it("materializes a private PDF artifact and rejects corrupt Chrome payloads", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    let invalid = false;
    const handle = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", kind: "pdf",
          contentBase64: invalid ? "YmFk" : "JVBERi0xLjQKZW5k",
          sizeBytes: invalid ? 3 : 12,
          createdAt: "2026-10-20T11:00:00.000Z" },
      }));
    };
    extension.on("message", handle);
    try {
      const pdf = await bridge.pdf({ tabId: "personal:7", filename: "report.pdf" });
      expect(pdf).toMatchObject({ kind: "pdf", tabId: "personal:7", sizeBytes: 12 });
      expect(pdf.path).toContain("personal-artifacts");
      expect(pdf.path).toContain("pdfs");
      expect(pdf.path).toContain("report.pdf");
      expect((await readFile(pdf.path)).toString("ascii").startsWith("%PDF-")).toBe(true);
      invalid = true;
      await expect(bridge.pdf({ tabId: "personal:7" })).rejects.toMatchObject({ code: "RELAY_PROTOCOL_ERROR" });
    } finally {
      extension.off("message", handle);
      await close();
    }
  });

  it("collects personal Chrome diagnostics serially without competing CDP debugger attachments", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const seen: string[] = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      if (request.operation) seen.push(request.operation);
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", text: request.operation === "console" ? "[error] Failed" : "1. GET https://api.test/ 500",
          truncated: false, collectedAt: "2026-10-20T11:00:00.000Z" },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.diagnostics({
        tabId: "personal:7", consoleLevel: "error", requestFilter: "api[.]test",
      })).resolves.toMatchObject({
        console: { text: "[error] Failed" },
        network: { text: "1. GET https://api.test/ 500" },
        traceActive: false, videoActive: false,
      });
      expect(seen).toEqual(["console", "networkList"]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("records a personal trace and video from the extension's screencast frames", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const seen: string[] = [];
    const cancelled: unknown[] = [];
    // A lossy WebP still: the RIFF header, then one VP8 key frame of 320x180.
    const still = (fill: number) => {
      const frame = Buffer.alloc(24, fill);
      frame.set([0x10, 0, 0, 0x9d, 0x01, 0x2a], 0);
      frame.writeUInt16LE(320, 6);
      frame.writeUInt16LE(180, 8);
      const head = Buffer.alloc(20);
      head.write("RIFF", 0, "ascii");
      head.writeUInt32LE(12 + frame.length, 4);
      head.write("WEBPVP8 ", 8, "ascii");
      head.writeUInt32LE(frame.length, 16);
      return Buffer.concat([head, frame]).toString("base64");
    };
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type === "recording-cancel") cancelled.push(request.recordingId);
      if (request.type !== "request" || !request.operation) return;
      seen.push(request.operation);
      const input = request.input as { recordingId?: string };
      if (request.operation === "videoStart" || request.operation === "videoStop") {
        // Frames precede the reply on the same socket, as Chrome's first and last frames do.
        extension.send(JSON.stringify({ type: "recording-frame", recordingId: input.recordingId, data: still(seen.length) }));
        extension.send(JSON.stringify({ type: "recording-frame", recordingId: "00000000-0000-4000-8000-000000000000", data: still(9) }));
        extension.send(JSON.stringify({
          type: "response", id: request.id, ok: true,
          result: { tabId: "personal:7", recordingId: input.recordingId, active: request.operation === "videoStart" },
        }));
        return;
      }
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", text: "ok", truncated: false, collectedAt: "2026-10-21T11:00:00.000Z" },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.traceStart({ tabId: "personal:7" })).resolves.toEqual({ tabId: "personal:7", active: true });
      const started = await bridge.videoStart({ tabId: "personal:7", filename: "demo.webm" });
      expect(started.path).toMatch(/personal-artifacts[\\/]videos[\\/][0-9a-f-]{36}-demo\.webm$/u);
      await expect(bridge.diagnostics({ tabId: "personal:7" }))
        .resolves.toMatchObject({ traceActive: true, videoActive: true });
      const video = await bridge.videoStop({ tabId: "personal:7" });
      expect(video).toMatchObject({ tabId: "personal:7", kind: "video", path: started.path });
      expect((await readFile(video.path)).subarray(0, 4).toString("hex")).toBe("1a45dfa3");
      const trace = await bridge.traceStop({ tabId: "personal:7" });
      expect(trace.files.map((file) => path.basename(file.path))).toEqual(["trace.json", "trace.webm"]);
      const document = JSON.parse(await readFile(trace.files[0]!.path, "utf8")) as { actions: Array<{ operation: string }> };
      expect(document.actions.map((action) => action.operation)).toEqual(["console", "networkList"]);
      // One recording served both, and it stopped with the trace; Chrome is told
      // to stop sending frames nobody here wants.
      expect(seen).toEqual(["videoStart", "console", "networkList", "videoStop"]);
      expect(cancelled[0]).toBe("00000000-0000-4000-8000-000000000000");
      await expect(bridge.diagnostics({ tabId: "personal:7" }))
        .resolves.toMatchObject({ traceActive: false, videoActive: false });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("routes network list and request inspection without exposing tab data through another tab", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<{ operation?: string; input?: unknown }> = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      requests.push({ ...(request.operation ? { operation: request.operation } : {}), input: request.input });
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", text: "1. GET https://example.test/api 200",
          truncated: false, collectedAt: "2026-10-20T10:00:00.000Z" },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.networkList({ tabId: "personal:7", filter: "example" }))
        .resolves.toMatchObject({ tabId: "personal:7", truncated: false });
      await expect(bridge.networkInspect({ tabId: "personal:7", index: 1, detail: "request" }))
        .resolves.toMatchObject({ tabId: "personal:7" });
      expect(requests).toEqual([
        { operation: "networkList", input: { tabId: "personal:7", filter: "example" } },
        { operation: "networkInspect", input: { tabId: "personal:7", index: 1, detail: "request" } },
      ]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("routes sanitized Chrome personal console reads through the authorized extension", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<{ operation?: string; input?: unknown }> = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      requests.push({ ...(request.operation ? { operation: request.operation } : {}), input: request.input });
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true,
        result: { tabId: "personal:7", text: "[error] TypeError: failed", truncated: false, collectedAt: "2026-10-20T10:00:00.000Z" },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.console({ tabId: "personal:7", pattern: "TypeError", onlyErrors: true, limit: 10 }))
        .resolves.toMatchObject({ text: "[error] TypeError: failed" });
      expect(requests).toEqual([{ operation: "console", input: { tabId: "personal:7", pattern: "TypeError", onlyErrors: true, limit: 10 } }]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });


  it.each(["https://example.com/", "file:///C:/Users/test/Downloads/preview.html"])("resolves viewport coordinates to authenticated structured refs before clicking or hovering on %s", async (url) => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<{ operation?: string; input: Record<string, unknown> }> = [];
    let target = { ref: "p-7", role: "link", name: "Help" };
    const respond = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type !== "request") return;
      requests.push({ ...(message.operation ? { operation: message.operation } : {}), input: message.input as Record<string, unknown> });
      const result = message.operation === "snapshot"
        ? {
          tabId: "personal:7", url,
          content: "- " + target.role + " " + JSON.stringify(target.name) + " [ref=" + target.ref + "]",
          refs: [target],
          pointTarget: target,
        }
        : { tabId: "personal:7", completed: true };
      extension.send(JSON.stringify({ type: "response", id: message.id, ok: true, result }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.click({ tabId: "personal:7", x: 31, y: 44 }))
        .resolves.toMatchObject({ tabId: "personal:7", completed: true });
      expect(requests.map((request) => request.operation)).toEqual(["snapshot", "click"]);
      expect(requests[0]?.input).toMatchObject({ tabId: "personal:7", point: { x: 31, y: 44 } });
      expect(requests[1]?.input).toMatchObject({
        tabId: "personal:7", ref: "p-7", x: 31, y: 44,
        guard: { ref: "p-7", role: "link", name: "Help" },
      });
      requests.length = 0;
      await expect(bridge.hover({ tabId: "personal:7", x: 31, y: 44 }))
        .resolves.toMatchObject({ completed: true });
      expect(requests.map((request) => request.operation)).toEqual(["snapshot", "hover"]);
      expect(requests[1]?.input).toMatchObject({ ref: "p-7", x: 31, y: 44 });

      // A pixel over a verified editor is resolved to a safe semantic ref:
      // it must not fall back to pixel-click's one-use confirmation.
      target = { ref: "p-editor-page-1", role: "textbox", name: "" };
      requests.length = 0;
      await expect(bridge.click({ tabId: "personal:7", x: 60, y: 40 }))
        .resolves.toMatchObject({ tabId: "personal:7", completed: true });
      expect(requests.map((request) => request.operation)).toEqual(["snapshot", "click"]);
      expect(requests[1]?.input).toMatchObject({
        tabId: "personal:7", ref: "p-editor-page-1", x: 60, y: 40,
        guard: { ref: "p-editor-page-1", role: "textbox", name: "" },
      });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });
  it("projects personal snapshots while preserving full authenticated refs and revision history", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const requests: Array<Record<string, unknown>> = [];
    let pageText = "Login page";
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request" || request.operation !== "snapshot") return;
      requests.push(request.input as Record<string, unknown>);
      extension.send(JSON.stringify({
        type: "response", id: request.id, ok: true, result: {
          tabId: "personal:7", url: "https://example.com/",
          pageInstanceId: "document-7",
          content: pageText + '\nInteractive elements:\n- button "Continue" [ref=p-7]\n- link "Help" [ref=p-8]',
          refs: [
            { ref: "p-7", role: "button", name: "Continue" },
            { ref: "p-8", role: "link", name: "Help" },
          ],
        },
      }));
    };
    extension.on("message", respond);
    try {
      const first = await bridge.snapshot({ tabId: "personal:7" });
      expect(first.state).toMatchObject({ kind: "full", documentId: "document-7", revision: 1 });
      const second = await bridge.snapshot({ tabId: "personal:7", knownRevision: 1 });
      expect(second.state?.kind).toBe("unchanged");
      expect(second.content).toBe("");
      pageText = "Updated";
      const projected = await bridge.snapshot({
        tabId: "personal:7", knownRevision: 1, filter: "interactive", maxChars: 110,
      });
      expect(projected.content).not.toContain("Updated");
      expect(projected.content).toContain('button "Continue"');
      expect(projected.state?.kind).toBe("full");
      expect(projected.state?.snapshot).toBe(projected.content);
      expect(projected.refs).toHaveLength(2);
      expect(requests[2]).toMatchObject({ tabId: "personal:7", forceFull: true });
      await expect(bridge.find({ tabId: "personal:7", query: "Continue", role: "button" }))
        .resolves.toMatchObject({ matches: [{ ref: "p-7" }] });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });
  it("finds fresh refs through the authenticated Chrome snapshot without a new extension operation", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const operations: string[] = [];
    const respond = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type !== "request") return;
      operations.push(message.operation ?? "");
      if (message.operation !== "snapshot") return;
      extension.send(JSON.stringify({
        type: "response", id: message.id, ok: true,
        result: {
          tabId: "personal:7", url: "https://example.com/",
          content: '- button "Enviar" [ref=valid-1]',
          refs: [
            { ref: "valid-1", role: "button", name: "Enviar" },
            { ref: "valid-2", role: "link", name: "Enviar relatório" },
          ],
        },
      }));
    };
    extension.on("message", respond);
    try {
      await expect(bridge.find({ tabId: "personal:7", query: "enviar", role: "button" }))
        .resolves.toMatchObject({
          matches: [{ ref: "valid-1", role: "button", name: "Enviar", score: 100 }],
        });
      expect(operations).toEqual(["snapshot"]);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("reclassifies a changed button before retrying any click", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    let snapshots = 0;
    let attempts = 0;
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      if (request.operation === "snapshot") {
        const name = snapshots++ === 0 ? "Continue" : "Excluir pedido";
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId, url: "https://example.test/", pageInstanceId: "same-page",
            content: '- button "' + name + '" [ref=p-7]',
            refs: [{ ref: "p-7", role: "button", name }] } }));
      } else if (request.operation === "click") {
        attempts += 1;
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: false,
          error: { code: "BROWSER_CONFIRMATION_INVALID",
            message: "Target preflight: target_changed. No click was dispatched." } }));
      }
    };
    extension.on("message", respond);
    try {
      await bridge.snapshot({ tabId });
      await expect(bridge.click({ tabId, ref: "p-7" }))
        .rejects.toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      expect(attempts).toBe(1);
      expect(snapshots).toBe(2);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("retries a harmless renamed live ref exactly once with a fresh guard", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    const tabId = "personal:7";
    let snapshots = 0;
    const clicks: Array<Record<string, unknown>> = [];
    const respond = (data: WebSocket.RawData) => {
      const request = JSON.parse(data.toString()) as WireMessage;
      if (request.type !== "request") return;
      if (request.operation === "snapshot") {
        const name = snapshots++ === 0 ? "Next" : "Open";
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId, url: "https://example.test/", pageInstanceId: "same-page",
            content: '- button "' + name + '" [ref=p-7]',
            refs: [{ ref: "p-7", role: "button", name }] } }));
      } else if (request.operation === "click") {
        clicks.push(request.input as Record<string, unknown>);
        const first = clicks.length === 1;
        extension.send(JSON.stringify({ type: "response", id: request.id, ok: !first,
          ...(first ? { error: { code: "BROWSER_CONFIRMATION_INVALID",
            message: "Target preflight: target_changed. No click was dispatched." } }
            : { result: { tabId, completed: true } }) }));
      }
    };
    extension.on("message", respond);
    try {
      await bridge.snapshot({ tabId });
      await expect(bridge.click({ tabId, ref: "p-7" })).resolves.toMatchObject({ completed: true });
      expect(clicks).toHaveLength(2);
      expect(clicks[0]).toMatchObject({ guard: { name: "Next" } });
      expect(clicks[1]).toMatchObject({ guard: { name: "Open" } });
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("returns a sensitive click confirmation without dispatch or Chrome UI", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge(undefined, PERSONAL_BROWSER_CAPABILITIES);
    const tabId = "personal:7";
    const prompts: WireMessage[] = [];
    const clicks: WireMessage[] = [];
    let approve = true;
    const respond = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type === "one-use-confirmation-request") {
        prompts.push(message);
        extension.send(JSON.stringify({
          type: "one-use-confirmation-result", id: message.id, tabId, approved: approve,
        }));
      }
      if (message.type !== "request") return;
      if (message.operation === "snapshot") {
        extension.send(JSON.stringify({ type: "response", id: message.id, ok: true,
          result: { tabId, url: "https://shop.example/checkout", pageInstanceId: "checkout-1",
            content: '- button "Pay now" [ref=p-pay]',
            refs: [{ ref: "p-pay", role: "button", name: "Pay now" }] },
        }));
      }
      if (message.operation === "click") {
        clicks.push(message);
        extension.send(JSON.stringify({ type: "response", id: message.id, ok: true,
          result: { tabId, completed: true } }));
      }
    };
    extension.on("message", respond);
    try {
      await bridge.snapshot({ tabId });
      const input = { tabId, ref: "p-pay" };
      const error = await bridge.click(input).catch((error: Error) => error);
      expect(error).toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      const { confirmationId } = JSON.parse((error as Error).message.slice("Confirmation required: ".length));
      expect(prompts).toHaveLength(0);
      expect(clicks).toHaveLength(0);
      await expect(bridge.click({ ...input, confirmationId })).resolves.toMatchObject({ completed: true });
      await expect(bridge.click({ ...input, confirmationId })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      expect(prompts).toHaveLength(0);
      expect(clicks).toHaveLength(1);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it("confirms two sensitive sequence controls before dispatching the batch once", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge(undefined, PERSONAL_BROWSER_CAPABILITIES);
    const tabId = "personal:7";
    const prompts: WireMessage[] = [];
    const batches: WireMessage[] = [];
    let allowBoth = true;
    const respond = (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as WireMessage;
      if (message.type === "one-use-confirmation-request") {
        prompts.push(message);
        extension.send(JSON.stringify({ type: "one-use-confirmation-result",
          id: message.id, tabId, approved: allowBoth || prompts.length % 2 === 1 }));
        return;
      }
      if (message.type !== "request") return;
      if (message.operation === "snapshot") {
        extension.send(JSON.stringify({ type: "response", id: message.id, ok: true,
          result: { tabId, url: "https://example.com/settings", pageInstanceId: "page1",
            content: '- button "Pay now" [ref=p-pay]\n- button "Delete record" [ref=p-delete]',
            refs: [{ ref: "p-pay", role: "button", name: "Pay now" },
              { ref: "p-delete", role: "button", name: "Delete record" }] },
        }));
      }
      if (message.operation === "sequence") {
        batches.push(message);
        extension.send(JSON.stringify({ type: "response", id: message.id, ok: true,
          result: { tabId, completed: true,
            steps: [{ index: 0, action: "click", completed: true },
              { index: 1, action: "click", completed: true }] },
        }));
      }
    };
    extension.on("message", respond);
    try {
      await bridge.snapshot({ tabId });
      const steps = [{ action: "click" as const, ref: "p-pay" },
        { action: "click" as const, ref: "p-delete" }];
      const first = await bridge.sequence({ tabId, steps }).catch((error: Error) => error);
      expect(first).toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      const firstReceipt = JSON.parse((first as Error).message.slice("Confirmation required: ".length));
      expect(firstReceipt.category).toBe("purchase-or-payment");
      const partial = [{ ...steps[0]!, confirmationId: firstReceipt.confirmationId }, steps[1]!];
      const second = await bridge.sequence({ tabId, steps: partial }).catch((error: Error) => error);
      expect(second).toMatchObject({ code: "ACTION_REQUIRES_CONFIRMATION" });
      const secondReceipt = JSON.parse((second as Error).message.slice("Confirmation required: ".length));
      expect(secondReceipt.category).toBe("delete-or-cancel");
      expect(batches).toHaveLength(0);
      expect(prompts).toHaveLength(0);
      const confirmed = [partial[0]!, { ...partial[1]!, confirmationId: secondReceipt.confirmationId }];
      await expect(bridge.sequence({ tabId, steps: [confirmed[0]!, { ...confirmed[1]!, confirmationId: firstReceipt.confirmationId }] }))
        .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      expect(batches).toHaveLength(0);
      await expect(bridge.sequence({ tabId, steps: confirmed })).resolves.toMatchObject({ completed: true });
      expect(prompts).toHaveLength(0);
      expect(batches).toHaveLength(1);
      expect((batches[0]?.input as Record<string, unknown>).steps).toEqual([
        expect.objectContaining({ action: "click", guard: expect.objectContaining({ ref: "p-pay" }) }),
        expect.objectContaining({ action: "click", guard: expect.objectContaining({ ref: "p-delete" }) }),
      ]);
      await expect(bridge.sequence({ tabId, steps: confirmed })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
      expect(batches).toHaveLength(1);
    } finally {
      extension.off("message", respond);
      await close();
    }
  });

  it.each(["stale_page", "stale_ref"])("rebinds a safe %s click only for the same document and element identity", async (reason) => {
    for (const [stableDocument, stableElement] of [[true, true], [false, true], [true, false]]) {
      const { bridge, extension, close } = await startAuthenticatedBridge();
      const tabId = "personal:7";
      const urls = ["https://app.example/settings", "https://app.example/settings/general"];
      let snapshots = 0;
      const clicks: Array<Record<string, unknown>> = [];
      const respond = (data: WebSocket.RawData) => {
        const message = JSON.parse(data.toString()) as WireMessage;
        if (message.type !== "request") return;
        if (message.operation === "snapshot") {
          const newer = snapshots++ > 0;
          extension.send(JSON.stringify({ type: "response", id: message.id, ok: true,
            result: { tabId, url: urls[Number(newer)],
              pageInstanceId: stableDocument || !newer ? "same-page" : "new-page",
              content: '- link "Help" [ref=' + (stableElement || !newer ? "p-help" : "p-replacement") + ']',
              refs: [{ ref: stableElement || !newer ? "p-help" : "p-replacement", role: "link", name: "Help" }] },
          }));
        }
        if (message.operation === "click") {
          clicks.push(message.input as Record<string, unknown>);
          const first = clicks.length === 1;
          extension.send(JSON.stringify({ type: "response", id: message.id, ok: !first,
            ...(first ? { error: { code: "BROWSER_CONFIRMATION_INVALID",
              message: "Target preflight: " + reason + ". No click was dispatched." } }
              : { result: { tabId, completed: true } }) }));
        }
      };
      extension.on("message", respond);
      try {
        await bridge.snapshot({ tabId });
        if (stableDocument && stableElement) {
          await expect(bridge.click({ tabId, ref: "p-help" })).resolves.toMatchObject({ completed: true });
          expect(clicks).toHaveLength(2);
          expect(clicks[0]).toMatchObject({ guard: { url: urls[0] } });
          expect(clicks[1]).toMatchObject({ guard: { url: urls[1] } });
        } else {
          await expect(bridge.click({ tabId, ref: "p-help" })).rejects.toMatchObject({
            code: "BROWSER_CONFIRMATION_INVALID",
          });
          expect(clicks).toHaveLength(1);
        }
        expect(snapshots).toBe(2);
      } finally {
        extension.off("message", respond);
        await close();
      }
    }
  });

  it("logs a safe peer error code with a terminal but never its private message", async () => {
    const events: Record<string, unknown>[]=[];
    const { bridge,extension,close }=await startAuthenticatedBridge(e => events.push(e));
    await primeReference(bridge, extension, "personal:1");
    events.length = 0;
    extension.on("message", data => { const m=JSON.parse(data.toString()) as WireMessage; if(m.type==="request") extension.send(JSON.stringify({ type:"response",id:m.id,ok:false,error:{code:"LOCATOR_NOT_FOUND",message:"secret-user-message"} })); });
    try {
      await expect(bridge.fill({tabId:"personal:1",ref:"ref",value:"secret-fill"})).rejects.toMatchObject({code:"LOCATOR_NOT_FOUND"});
      expect(events.filter(e=>e.event==="browser_latency")).toEqual([expect.objectContaining({outcome:"error",errorCode:"LOCATOR_NOT_FOUND"})]);
      expect(JSON.stringify(events)).not.toContain("secret-");
    } finally {await close();}
  });
  it("correlates concurrent tabs and fresh sequential calls without logging input or trusting peer metrics", async () => {
    const events: Record<string, unknown>[] = [];
    const { bridge, extension, close } = await startAuthenticatedBridge(e => events.push(e));
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const requests: WireMessage[] = [];
    await primeReference(bridge, extension, "personal:1");
    await primeReference(bridge, extension, "personal:2");
    events.length = 0;
    extension.on("message", data => {
      const m = JSON.parse(data.toString()) as WireMessage;
      if (m.type !== "request") return;
      requests.push(m);
      extension.send(JSON.stringify({ type: "response", id: m.id, ok: true,
        result: { tabId: (m.input as { tabId: string }).tabId, completed: true },
        timing: { receivedAt: Date.now(), totalMs: 2, queueMs: 0, actionMs: 1, snapshotMs: 1, serializationMs: 0,
          value: "secret-peer-value", contentBase64: "secret-image" } }));
    });
    try {
      await Promise.all(ids.map((requestId, i) => bridge.fill({ tabId: "personal:" + (i+1), ref: "ref", value: "secret-fill-value" },
        { latency: { requestId, gatewayRequestId: requestId }, invocationId: requestId } as never)));
      await bridge.fill({ tabId: "personal:1", ref: "ref", value: "secret-sequential-value" },
        { latency: { requestId: ids[0], gatewayRequestId: ids[0] }, invocationId: ids[0] } as never);
      const terminal = events.filter(e => e.event === "browser_latency" && e.layer === "bridge");
      expect(terminal).toHaveLength(3);
      expect(terminal.map(e => e.requestId)).toEqual([ids[0], ids[1], ids[0]]);
      expect(new Set(terminal.map(e => e.bridgeRequestId)).size).toBe(3);
      for (const e of terminal) {
        expect(e.outcome).toBe("success");
        expect(e.durationMs).toEqual(expect.any(Number));
        expect(e.durationMs as number).toBeGreaterThanOrEqual(0);
        expect(e.requestBytes as number).toBeGreaterThan(0);
        expect(e.responseBytes as number).toBeGreaterThan(0);
        expect(e.extensionTotalMs).toBe(2);
        expect(JSON.stringify(e).length).toBeLessThan(2048);
      }
      expect(requests.every(m => m.measureTiming === true)).toBe(true);
      expect(JSON.stringify(terminal)).not.toMatch(/secret-|token|ownerScope/);
    } finally { await close(); }
  });

  it("emits exactly one terminal event after mutation cancellation and ignores late replies", async () => {
    const events: Record<string, unknown>[] = [];
    const { bridge, extension, close } = await startAuthenticatedBridge(e => events.push(e));
    const controller = new AbortController();
    try {
      await primeReference(bridge, extension, "personal:7");
      events.length = 0;
      const dispatched = nextWireMessage(extension, m => m.type === "request");
      const result = bridge.fill({ tabId: "personal:7", ref: "ref", value: "secret" }, { signal: controller.signal });
      const rejection = expect(result).rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      const request = await dispatched;
      controller.abort();
      await rejection;
      extension.send(JSON.stringify({ type: "response", id: request.id, ok: true, result: { tabId: "personal:7", completed: true } }));
      const terminal = events.filter(e => e.event === "browser_latency");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]).toMatchObject({ outcome: "cancelled", errorCode: "EXECUTION_OUTCOME_UNKNOWN" });
    } finally { await close(); }
  });

  it("materializes the extension, rejects an invalid token and accepts authenticated RPC", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const extensionDir = path.join(root, "browser", "personal-extension");
    await mkdir(extensionDir, { recursive: true });
    await writeFile(path.join(extensionDir, "browser-status.html"), "old popup");
    await writeFile(path.join(extensionDir, "tab-sharing.js"), "old popup script");
    await writeFile(path.join(extensionDir, "manifest.json"), JSON.stringify({ version: "0.1.0" }));
    await writeFile(path.join(extensionDir, "service-worker.js"), 'const EXTENSION_VERSION = "0.1.0";');
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({
      stateRoot: root,
      port,
    });

    const manifestPath = path.join(
      root,
      "browser",
      "personal-extension",
      "manifest.json",
    );
    const workerPath = path.join(
      root,
      "browser",
      "personal-extension",
      "service-worker.js",
    );
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      manifest_version: number;
      version: string;
      permissions: string[];
    };
    const workerSource = await readFile(workerPath, "utf8");
    const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)?.[1];

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe(PERSONAL_BROWSER_EXTENSION_VERSION);
    expect(workerSource).toContain('const EXTENSION_VERSION = "' + manifest.version + '";');
    expect((await readdir(extensionDir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect((await stat(workerPath)).mtimeMs).toBeLessThanOrEqual((await stat(manifestPath)).mtimeMs);
    await expect(readFile(path.join(extensionDir, "browser-status.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(extensionDir, "tab-sharing.js"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(manifest.permissions).toEqual(expect.arrayContaining([
      "tabs",
      "scripting",
      "storage",
      "debugger",
    ]));
    expect(manifest.permissions).not.toContain("management");
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(() => new Script(workerSource)).not.toThrow();
    const popupHtml = await readFile(path.join(root, "browser", "personal-extension", "secret-provision.html"), "utf8");
    const popupJs = await readFile(path.join(root, "browser", "personal-extension", "secret-provision.js"), "utf8");
    expect(popupHtml).toContain("MCP_CONTRACT_PREPARE_TOKEN");
    expect(popupHtml).toContain("secret-provision.js");
    expect(() => new Script(popupJs)).not.toThrow();
    expect(workerSource).toContain("chrome.storage.session");

    const rejected = new WebSocket(
      `ws://127.0.0.1:${port}/?token=invalid`,
    );
    const rejectedCode = await new Promise<number>((resolve, reject) => {
      rejected.once("close", (code) => resolve(code));
      rejected.once("error", reject);
    });
    expect(rejectedCode).toBe(1008);
    expect(bridge.isConnected()).toBe(false);

    const extension = await connectExtension(port, token!);
    expect(bridge.isConnected()).toBe(true);
    expect(bridge.connectionInfo()).toMatchObject({
      connected: true,
      browser: "chrome",
      profile: "personal",
      protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
      extensionVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
      capabilities: [...PERSONAL_BROWSER_CAPABILITIES],
    });

    extension.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        type?: string;
        id?: string;
        operation?: string;
      };
      if (message.type !== "request" || !message.id) return;
      if (message.operation !== "tabs") return;
      extension.send(JSON.stringify({
        type: "response",
        id: message.id,
        ok: true,
        result: { tabs: [] },
      }));
    });

    await expect(bridge.tabs({})).resolves.toEqual({ tabs: [] });

    extension.close();
    await new Promise<void>((resolve) => extension.once("close", () => resolve()));
    await bridge.close();
  });

  it("reserves the owner input origin in the generated personal browser denylist", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-owner-input-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port, ownerInputOrigin: "https://edge.example" });
    try {
      const source = await readFile(path.join(root, "browser", "personal-extension", "service-worker.js"), "utf8");
      expect(source).toContain('const BLOCKED_PRIVATE_ORIGINS = new Set(["https://edge.example"]);');
    } finally {
      await bridge.close();
    }
  });

  it("materializes configured private-site origins into the personal denylist", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const privateDirectory = path.join(root, "browser", "private");
    await mkdir(privateDirectory, { recursive: true });
    await writeFile(
      path.join(privateDirectory, "site-policies.json"),
      JSON.stringify([{
        siteId: "private-test",
        entryUrl: "https://private.example.test/app",
        allowedOrigins: [
          "https://private.example.test",
          "https://api.private.example.test",
        ],
      }]),
      "utf8",
    );
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port });
    const workerSource = await readFile(
      path.join(root, "browser", "personal-extension", "service-worker.js"),
      "utf8",
    );

    expect(workerSource).toContain(
      'const BLOCKED_PRIVATE_ORIGINS = new Set(["https://api.private.example.test","https://private.example.test"]);',
    );
    await bridge.close();
  });

  it("keeps personal screenshot bytes in memory without saving a file", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    try {
      extension.on("message", (data) => {
        const message = JSON.parse(data.toString()) as WireMessage;
        if (message.type !== "request" || message.operation !== "screenshot" || !message.id) return;
        extension.send(JSON.stringify({
          type: "response",
          id: message.id,
          ok: true,
          result: {
            tabId: "personal:7",
            path: "personal://screenshot/test.jpg",
            sizeBytes: 3,
            mimeType: "image/jpeg",
            contentBase64: "YWJj",
          },
        }));
      });

      const result = await bridge.screenshot({ tabId: "personal:7" });
      expect(result.path).toMatch(/^personal:\/\/screenshot\/[0-9a-f-]{36}\.jpg$/u);
      expect(result.sizeBytes).toBe(3);
      expect(path.isAbsolute(result.path)).toBe(false);
      await expect(readFile(result.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(result).toMatchObject({
        mimeType: "image/jpeg",
        contentBase64: "YWJj",
      });
      // More than ten images may be reused; retention is limited by bytes,
      // not by an arbitrary count of screenshots.
      for (let i = 0; i < 11; i += 1) await bridge.screenshot({ tabId: "personal:7" });
      const cache = (bridge as unknown as { uploadableScreenshots: Map<string, unknown> }).uploadableScreenshots;
      expect(cache.size).toBe(12);
      expect(cache.has(result.path)).toBe(true);
    } finally {
      await close();
    }
  });

  it("accepts extensions with additional or missing optional capabilities", async () => {
    const { bridge, extension: original, token, port, close } = await startAuthenticatedBridge();
    let newer: WebSocket | undefined;
    let older: WebSocket | undefined;
    try {
      newer = await connectExtension(port, token, [...PERSONAL_BROWSER_CAPABILITIES, "futureBrowserAction"], "0.4.0");
      expect(bridge.connectionInfo()).toMatchObject({
        extensionVersion: "0.4.0",
        capabilities: expect.arrayContaining(["futureBrowserAction"]),
      });
      older = await connectExtension(port, token, ["tabs", "open", "navigate", "snapshot", "click", "fill", "press", "closeTab", "finishTask"], "0.2.0");
      expect(bridge.connectionInfo().extensionVersion).toBe("0.2.0");
      await expect(bridge.snapshot({ tabId: "personal:7", includeAccessibility: true })).rejects.toMatchObject({ code: "BROWSER_CAPABILITY_UNSUPPORTED" });
      await expect(bridge.wait({ tabId: "personal:7", timeoutMs: 100 })).rejects.toMatchObject({
        code: "BROWSER_CAPABILITY_UNSUPPORTED",
        message: expect.stringContaining("0.2.0"),
      });
      expect(bridge.isConnected()).toBe(true);
    } finally {
      newer?.close();
      older?.close();
      original.close();
      await close();
    }
  });

  it("rejects extensions missing a mandatory browser capability", async () => {
    const { bridge, token, port, close } = await startAuthenticatedBridge();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const closed = new Promise<number>((resolve) => socket.once("close", resolve));
      socket.send(JSON.stringify({
        type: "hello",
        protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
        extensionVersion: "0.1.0",
        browser: "chrome",
        profile: "personal",
        capabilities: ["tabs", "open"],
      }));
      await expect(closed).resolves.toBe(1008);
      expect(bridge.isConnected()).toBe(true);
    } finally {
      socket.close();
      await close();
    }
  });

  it("keeps the installed extension connected without requesting a redundant reload", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    try {
      const messages: string[] = [];
      extension.on("message", (data) => {
        messages.push((JSON.parse(data.toString()) as { type: string }).type);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(messages).not.toContain("reload-extension");
      expect(bridge.connectionInfo()).toMatchObject({
        extensionVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
        expectedExtensionVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
        reloadPending: false,
      });
    } finally {
      await close();
    }
  });

  it("requests a newer installed version on a compatible older hello", async () => {
    const { bridge, token, port, close } = await startAuthenticatedBridge();
    const old = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    try {
      await new Promise<void>((resolve, reject) => {
        old.once("open", resolve);
        old.once("error", reject);
      });
      const reload = nextWireMessage(old, (message) => message.type === "reload-extension");
      old.send(JSON.stringify({
        type: "hello", protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
        extensionVersion: "1.17.4", browser: "chrome", profile: "personal",
        capabilities: [...PERSONAL_BROWSER_CAPABILITIES],
      }));
      await expect(reload).resolves.toMatchObject({
        type: "reload-extension", expectedVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
      });
      expect(bridge.connectionInfo()).toMatchObject({
        connected: true, extensionVersion: "1.17.4",
        expectedExtensionVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
        reloadPending: true,
      });
    } finally {
      old.close();
      await close();
    }
  });

  it("recovers after version N+1 reconnects and requires new snapshot references", async () => {
    const { bridge, token, port, close } = await startAuthenticatedBridge();
    let old: WebSocket | undefined;
    let updated: WebSocket | undefined;
    try {
      old = await connectExtension(port, token, PERSONAL_BROWSER_CAPABILITIES, "1.17.4");
      old.close();
      updated = await connectExtension(port, token, PERSONAL_BROWSER_CAPABILITIES,
        PERSONAL_BROWSER_EXTENSION_VERSION);
      expect(bridge.connectionInfo()).toMatchObject({
        extensionVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
        reloadPending: false,
      });
      await expect(bridge.wait({ tabId: "personal:7", timeoutMs: 100 })).rejects.toMatchObject({
        code: "BROWSER_CONFIRMATION_INVALID",
        message: expect.stringContaining("fresh browser_snapshot"),
      });
      updated.on("message", (data) => {
        const request = JSON.parse(data.toString()) as WireMessage;
        if (request.type !== "request" || request.operation !== "snapshot") return;
        updated?.send(JSON.stringify({ type: "response", id: request.id, ok: true,
          result: { tabId: "personal:7", url: "https://example.com/",
            title: "Example", content: "safe", refs: [] } }));
      });
      await expect(bridge.snapshot({ tabId: "personal:7" })).resolves.toMatchObject({
        url: "https://example.com/",
      });
    } finally {
      old?.close();
      updated?.close();
      await close();
    }
  });

  it("sends the reload request before a 1008 close on an obsolete protocol", async () => {
    const { bridge, token, port, close } = await startAuthenticatedBridge();
    const old = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    try {
      await new Promise<void>((resolve, reject) => {
        old.once("open", resolve);
        old.once("error", reject);
      });
      const reload = nextWireMessage(old, (message) => message.type === "reload-extension");
      const closed = new Promise<number>((resolve) => old.once("close", resolve));
      old.send(JSON.stringify({
        type: "hello", protocolVersion: 999,
        extensionVersion: "1.17.4", browser: "chrome", profile: "personal",
        capabilities: [...PERSONAL_BROWSER_CAPABILITIES],
      }));
      await expect(reload).resolves.toMatchObject({
        type: "reload-extension", expectedVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
      });
      await expect(closed).resolves.toBe(1008);
      expect(bridge.connectionInfo().reloadPending).toBe(true);
    } finally {
      old.close();
      await close();
    }
  });

  it("never sends a reload while a call is pending and limits retries to three with a 60-second cooldown", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    type ReloadBridge = {
      socket: WebSocket;
      observedExtensionVersion: string;
      pending: Map<string, unknown>;
      reloadAttempts: number;
      lastReloadAt: number;
      requestExtensionReload(socket: WebSocket): boolean;
    };
    const state = bridge as unknown as ReloadBridge;
    try {
      state.observedExtensionVersion = "1.17.4";
      state.pending.set("in-flight", {});
      expect(state.requestExtensionReload(state.socket)).toBe(false);
      expect(state.reloadAttempts).toBe(0);
      state.pending.delete("in-flight");
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) state.lastReloadAt -= 60_001;
        const received = nextWireMessage(extension, (message) => message.type === "reload-extension");
        expect(state.requestExtensionReload(state.socket)).toBe(true);
        await received;
        expect(state.reloadAttempts).toBe(attempt);
        expect(state.requestExtensionReload(state.socket)).toBe(false);
        expect(state.reloadAttempts).toBe(attempt);
      }
      state.lastReloadAt -= 60_001;
      expect(state.requestExtensionReload(state.socket)).toBe(false);
      expect(bridge.connectionInfo()).toMatchObject({
        reloadPending: false,
        reloadReason: expect.stringContaining("three attempts"),
      });
    } finally {
      await close();
    }
  });

  it("requires a compatible hello before activating an authenticated socket", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port });
    const workerSource = await readFile(
      path.join(root, "browser", "personal-extension", "service-worker.js"),
      "utf8",
    );
    const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)?.[1];
    if (!token) throw new Error("Personal browser token was not materialized.");

    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    expect(bridge.isConnected()).toBe(false);

    const closed = new Promise<number>((resolve) => {
      socket.once("close", (code) => resolve(code));
    });
    socket.send(JSON.stringify({
      type: "hello",
      protocolVersion: 999,
      extensionVersion: PERSONAL_BROWSER_EXTENSION_VERSION,
      browser: "chrome",
      profile: "personal",
      capabilities: [...PERSONAL_BROWSER_CAPABILITIES],
    }));

    await expect(closed).resolves.toBe(1008);
    expect(bridge.isConnected()).toBe(false);
    await bridge.close();
  });

  it("sends cooperative cancel and distinguishes read cancellation from unknown mutation outcome", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    try {
      const readController = new AbortController();
      const readRequestPromise = nextWireMessage(
        extension,
        (message) => message.type === "request" && message.operation === "wait",
      );
      const read = bridge.wait(
        { tabId: "personal:1", timeoutMs: 30_000 },
        { signal: readController.signal },
      );
      const readRequest = await readRequestPromise;
      const readCancelPromise = nextWireMessage(
        extension,
        (message) => message.type === "cancel" && message.id === readRequest.id,
      );
      readController.abort();

      await expect(read).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      await expect(readCancelPromise).resolves.toMatchObject({
        type: "cancel",
        id: readRequest.id,
      });

      extension.on("message", (data) => {
        const message = JSON.parse(data.toString()) as WireMessage;
        if (message.type !== "request" || message.operation !== "snapshot") return;
        extension.send(JSON.stringify({
          type: "response", id: message.id, ok: true,
          result: {
            tabId: "personal:1", url: "https://example.com/",
            content: '- button "Read help" [ref=p-generation-1]',
            refs: [{ ref: "p-generation-1", role: "button", name: "Read help" }],
          },
        }));
      });
      await bridge.snapshot({ tabId: "personal:1" });
      const mutationController = new AbortController();
      const mutationRequestPromise = nextWireMessage(
        extension,
        (message) => message.type === "request" && message.operation === "click",
      );
      const mutation = bridge.click(
        { tabId: "personal:1", ref: "p-generation-1" },
        { signal: mutationController.signal },
      );
      const mutationRequest = await mutationRequestPromise;
      const mutationCancelPromise = nextWireMessage(
        extension,
        (message) => message.type === "cancel" && message.id === mutationRequest.id,
      );
      mutationController.abort();

      await expect(mutation).rejects.toMatchObject({
        code: "EXECUTION_OUTCOME_UNKNOWN",
      });
      await expect(mutationCancelPromise).resolves.toMatchObject({
        type: "cancel",
        id: mutationRequest.id,
      });
    } finally {
      await close();
    }
  });

  it("bounds calls by the upstream deadline and propagates the effective deadline", async () => {
    const events: Record<string, unknown>[] = [];
    const { bridge, extension, close } = await startAuthenticatedBridge(e => events.push(e));
    try {
      const deadlineAt = new Date(Date.now() + 500).toISOString();
      const requestPromise = nextWireMessage(
        extension,
        (message) => message.type === "request" && message.operation === "tabs",
      );
      const call = bridge.tabs(
        {},
        {
          deadline: {
            requestedTimeoutMs: 500,
            effectiveTimeoutMs: 500,
            deadlineAt,
          },
        },
      );
      const request = await requestPromise;

      expect(typeof request.deadlineAt).toBe("string");
      expect(Date.parse(String(request.deadlineAt))).toBeLessThanOrEqual(
        Date.parse(deadlineAt),
      );
      await expect(call).rejects.toMatchObject({ code: "BROWSER_WORKER_TIMEOUT" });
      expect(events.filter(e => e.event === "browser_latency")).toEqual([expect.objectContaining({ outcome:"timeout",errorCode:"BROWSER_WORKER_TIMEOUT" })]);
    } finally {
      await close();
    }
  });

  it("reports the last allowlisted Chrome phase even when a snapshot never responds", async () => {
    const events: Record<string, unknown>[] = [];
    const { bridge, extension, close } = await startAuthenticatedBridge(e => events.push(e));
    try {
      const requestPromise = nextWireMessage(extension, m => m.type === "request" && m.operation === "snapshot");
      const call = bridge.snapshot({ tabId: "personal:7" }, {
        deadline: { requestedTimeoutMs: 500, effectiveTimeoutMs: 500,
          deadlineAt: new Date(Date.now() + 500).toISOString() },
      });
      const assertion = expect(call).rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      const request = await requestPromise;
      extension.send(JSON.stringify({ type: "request-phase", id: request.id, phase: "snapshot-script" }));
      extension.send(JSON.stringify({ type: "request-phase", id: request.id, phase: "secret-page-content" }));
      await assertion;
      expect(events).toContainEqual(expect.objectContaining({
        event: "mcp_v3_personal_browser_operation_stopped", phase: "snapshot-script",
        bridgeRequestId: request.id, connected: true, errorCode: "EXECUTION_OUTCOME_UNKNOWN",
      }));
      expect(JSON.stringify(events)).not.toContain("secret-page-content");
    } finally { await close(); }
  });

  it("isolates pending calls by connection generation", async () => {
    const { bridge, extension: first, token, port, close } =
      await startAuthenticatedBridge();
    let second: WebSocket | undefined;
    try {
      const oldRequestPromise = nextWireMessage(
        first,
        (message) => message.type === "request" && message.operation === "tabs",
      );
      const oldCall = bridge.tabs({});
      await oldRequestPromise;

      second = await connectExtension(port, token);
      await expect(oldCall).rejects.toMatchObject({ code: "BROWSER_DISCONNECTED" });

      second.on("message", (data) => {
        const message = JSON.parse(data.toString()) as WireMessage;
        if (message.type !== "request" || message.operation !== "tabs" || !message.id) return;
        second?.send(JSON.stringify({
          type: "response",
          id: message.id,
          ok: true,
          result: { tabs: [] },
        }));
      });

      await expect(bridge.tabs({})).resolves.toEqual({ tabs: [] });
    } finally {
      second?.close();
      await close();
    }
  });
});

describe("PersonalBrowserBridge popup messages", () => {
  const message = (id: string, extra: Record<string, unknown> = {}) => ({
    id: `msg_${id}-0000`, text: `nota ${id}`, sentAt: "2026-10-28T15:00:00.000Z", ...extra,
  });

  it("hands popup messages to the call on their task once and tells the extension they were delivered", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const pending: number[] = [];
    const bridge = await PersonalBrowserBridge.start({
      stateRoot: root, port, onUserMessagesPending: (count) => pending.push(count),
    });
    const workerSource = await readFile(path.join(root, "browser", "personal-extension", "service-worker.js"), "utf8");
    const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)![1]!;
    const extension = await connectExtension(port, token);
    try {
      const delivered = nextWireMessage(extension, (wire) => wire.type === "task-messages-delivered");
      extension.send(JSON.stringify({ type: "task-messages", messages: [
        message("aaaaaaaa", { taskId: "task-1", tabIds: ["personal:7"] }),
        message("bbbbbbbb", { taskId: "task-2", tabIds: ["personal:9"] }),
        message("cccccccc"),
      ] }));
      await waitUntil(() => bridge.pendingUserMessages() === 3);
      expect(pending).toEqual([3]);

      // A call on task-1's tab takes task-1's message and the one written outside any task.
      expect(bridge.takeUserMessages({ tabId: "personal:7" }).map((entry) => entry.text)).toEqual(["nota aaaaaaaa", "nota cccccccc"]);
      await expect(delivered).resolves.toMatchObject({ ids: ["msg_aaaaaaaa-0000", "msg_cccccccc-0000"] });
      expect(bridge.takeUserMessages({ taskId: "task-1" })).toEqual([]);
      // A call that names no task (files, commands) takes the rest.
      const rest = nextWireMessage(extension, (wire) => wire.type === "task-messages-delivered");
      expect(bridge.takeUserMessages({}).map((entry) => entry.taskId)).toEqual(["task-2"]);
      await expect(rest).resolves.toMatchObject({ ids: ["msg_bbbbbbbb-0000"] });
      expect(pending).toEqual([3, 1, 0]);

      // Sent again after a reconnect, delivered messages are only acknowledged again.
      const again = nextWireMessage(extension, (wire) => wire.type === "task-messages-delivered");
      extension.send(JSON.stringify({ type: "task-messages", messages: [message("aaaaaaaa", { taskId: "task-1" })] }));
      await expect(again).resolves.toMatchObject({ ids: ["msg_aaaaaaaa-0000"] });
      expect(bridge.pendingUserMessages()).toBe(0);
    } finally {
      extension.close();
      await bridge.close();
    }
  });

  it("shows the agent's question in the popup and waits for the answer", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    try {
      const asked = nextWireMessage(extension, (wire) => wire.type === "task-question");
      const answer = bridge.userMessages({ taskId: "task-1", question: "A barra piscou?", waitMs: 5_000 });
      await expect(asked).resolves.toMatchObject({ taskId: "task-1", question: "A barra piscou?" });
      extension.send(JSON.stringify({ type: "task-messages", messages: [
        message("dddddddd", { taskId: "task-1", tabIds: ["personal:7"] }),
      ] }));
      await expect(answer).resolves.toEqual({ asked: true, messages: [{
        id: "msg_dddddddd-0000", text: "nota dddddddd", sentAt: "2026-10-28T15:00:00.000Z", taskId: "task-1",
      }] });
      // Nothing new: the call returns at once without waiting.
      await expect(bridge.userMessages({ taskId: "task-1" })).resolves.toEqual({ messages: [] });
    } finally {
      await close();
    }
  });

  it("takes the user's reply from the chat card into the same inbox and shows it in the popup", async () => {
    const { bridge, extension, close } = await startAuthenticatedBridge();
    try {
      const shown = nextWireMessage(extension, (wire) => wire.type === "task-messages-external");
      const answer = bridge.userMessages({ taskId: "task-1", question: "Posso apagar?", waitMs: 5_000 });
      const posted = await bridge.postUserMessage({ taskId: "task-1", text: "Pode apagar." });
      expect(posted).toEqual({ id: expect.stringMatching(/^msg_[0-9a-f-]{36}$/u), accepted: true, delivered: false });
      await expect(shown).resolves.toMatchObject({ message: { id: posted.id, text: "Pode apagar.", taskId: "task-1" } });
      await expect(answer).resolves.toMatchObject({ asked: true, messages: [{ id: posted.id, text: "Pode apagar." }] });
      // The extension sends it back with its own copies after a reconnect: it is only acknowledged.
      const again = nextWireMessage(extension, (wire) => wire.type === "task-messages-delivered");
      extension.send(JSON.stringify({ type: "task-messages", messages: [
        { id: posted.id, text: "Pode apagar.", sentAt: "2026-10-28T15:00:00.000Z", taskId: "task-1" },
      ] }));
      await expect(again).resolves.toMatchObject({ ids: [posted.id] });
      expect(bridge.pendingUserMessages()).toBe(0);
    } finally {
      await close();
    }
  });

  it("keeps a plan-bound card message for its own conversation even with Chrome closed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-plan-card-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port });
    try {
      const ownPlan = "plan_00000000-0000-4000-8000-000000000001";
      const otherPlan = "plan_00000000-0000-4000-8000-000000000002";
      const sent = await bridge.postUserMessage({ taskId: ownPlan, text: "Sincronize a main", id: "msg_plancheck00001" });
      expect(sent).toEqual({ id: "msg_plancheck00001", accepted: true, delivered: false });
      expect(bridge.takeUserMessages({})).toEqual([]);
      expect(bridge.takeUserMessages({ planId: otherPlan })).toEqual([]);
      expect(bridge.pendingUserMessages()).toBe(1);
      expect(bridge.takeUserMessages({ planId: ownPlan }).map((m) => m.text)).toEqual(["Sincronize a main"]);
      expect(await bridge.postUserMessage({ taskId: ownPlan, text: "Sincronize a main", id: "msg_plancheck00001" }))
        .toMatchObject({ accepted: true, delivered: true });
    } finally {
      await bridge.close();
    }
  });

  it("keeps the chat card's messages working with Chrome closed or an older extension", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port });
    try {
      // No extension at all: the card writes and the agent reads, in the companion.
      const answer = bridge.userMessages({ taskId: "task-1", question: "Posso seguir?", waitMs: 5_000 });
      const posted = await bridge.postUserMessage({ taskId: "task-1", text: "Pode.", id: "msg_card12345" });
      await expect(answer).resolves.toMatchObject({ asked: true, messages: [{ id: "msg_card12345", text: "Pode." }] });
      // The card sends the same id again when ChatGPT lost the first answer: accepted, never twice.
      await expect(bridge.postUserMessage({ taskId: "task-1", text: "Pode.", id: "msg_card12345" }))
        .resolves.toEqual({ id: "msg_card12345", accepted: true, delivered: true });
      expect(bridge.pendingUserMessages()).toBe(0);
      expect(posted.id).toBe("msg_card12345");

      const workerSource = await readFile(path.join(root, "browser", "personal-extension", "service-worker.js"), "utf8");
      const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)![1]!;
      const extension = await connectExtension(port, token,
        PERSONAL_BROWSER_CAPABILITIES.filter((capability) => capability !== "taskMessagesV1"), "1.12.1");
      try {
        await bridge.postUserMessage({ text: "Outra.", id: "msg_card67890" });
        // Asked again by the card before the agent took it: accepted, not yet delivered, still once.
        await expect(bridge.postUserMessage({ text: "Outra.", id: "msg_card67890" }))
          .resolves.toEqual({ id: "msg_card67890", accepted: true, delivered: false });
        await expect(bridge.userMessages({})).resolves.toMatchObject({ messages: [{ text: "Outra." }] });
        await expect(bridge.postUserMessage({ text: "Outra.", id: "msg_card67890" }))
          .resolves.toMatchObject({ delivered: true });
      } finally {
        extension.close();
      }
    } finally {
      await bridge.close();
    }
  });

  it("hands the wake what reaches the agent's inbox and the tabs the user hands back, and notifies each question once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
    temporaryRoots.push(root);
    const port = await reservePort();
    const queued: unknown[] = [];
    const switches: boolean[] = [];
    const notices: Array<{ title: string; body: string }> = [];
    const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port, chatWake: {
      queue: (event) => { queued.push(event); },
      resolveHandback: () => undefined,
      setEnabled: (enabled) => { switches.push(enabled); },
    }, notify: (notice) => { notices.push(notice); } });
    const workerSource = await readFile(path.join(root, "browser", "personal-extension", "service-worker.js"), "utf8");
    const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)![1]!;

    // The agent asks for a choice and ends its turn: one notification, however often it reads.
    const choice = { taskId: "task-2", question: "Qual caminho?", options: ["Manter", "Trocar"] };
    await expect(bridge.userMessages(choice)).resolves.toEqual({ messages: [], asked: true });
    await bridge.userMessages(choice);
    expect(notices).toEqual([{ title: "O agente espera sua escolha",
      body: "Qual caminho?\nA) Manter\nB) Trocar\n\nResponda no cartão da conversa no ChatGPT." }]);

    const extension = await connectExtension(port, token);
    try {
      extension.send(JSON.stringify({ type: "wake-settings", enabled: false }));
      extension.send(JSON.stringify({ type: "task-messages", messages: [
        { id: "msg_eeeeeeee-0000", text: "nota", sentAt: "2026-10-28T15:00:00.000Z", taskId: "task-1" },
      ] }));
      extension.send(JSON.stringify({ type: "wake-event", kind: "handback", tabId: "personal:7", reason: "Faça login" }));
      extension.send(JSON.stringify({ type: "wake-event", kind: "handback", tabId: "managed:1" }));
      const posted = await bridge.postUserMessage({ taskId: "task-1", text: "Pelo cartão" });
      await waitUntil(() => queued.length === 3);
      expect(switches).toEqual([false]);
      expect(queued).toEqual(expect.arrayContaining([
        { kind: "message", messageId: "msg_eeeeeeee-0000", text: "nota", taskId: "task-1" },
        { kind: "handback", tabId: "personal:7", reason: "Faça login" },
        { kind: "message", messageId: posted.id, text: "Pelo cartão", taskId: "task-1" },
      ]));
      expect(bridge.hasUserMessage("msg_eeeeeeee-0000")).toBe(true);
      // Written into the conversation, the message reached the agent; the popup hears it was delivered.
      const delivered = nextWireMessage(extension, (wire) => wire.type === "task-messages-delivered");
      bridge.deliverWokenMessages(["msg_eeeeeeee-0000"]);
      await expect(delivered).resolves.toEqual({ type: "task-messages-delivered", ids: ["msg_eeeeeeee-0000"] });
      expect(bridge.hasUserMessage("msg_eeeeeeee-0000")).toBe(false);
      expect(bridge.takeUserMessages({ taskId: "task-1" }).map((message) => message.text)).toEqual(["Pelo cartão"]);
      // It went with a call's result: delivered, so the wake has nothing left to write.
      expect(bridge.hasUserMessage(posted.id)).toBe(false);

      const shown = nextWireMessage(extension, (wire) => wire.type === "wake-status");
      bridge.showChatWakeStatus({ enabled: true, waiting: 2, recent: [] });
      await expect(shown).resolves.toEqual({ type: "wake-status", status: { enabled: true, waiting: 2, recent: [] } });
    } finally {
      extension.close();
      await bridge.close();
    }
  });
});

async function waitUntil(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Condition not reached.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function primeReference(
  bridge: PersonalBrowserBridge,
  extension: WebSocket,
  tabId: string,
  ref = "ref",
): Promise<void> {
  const respond = (data: WebSocket.RawData) => {
    const message = JSON.parse(data.toString()) as WireMessage;
    if (message.type !== "request" || message.operation !== "snapshot") return;
    extension.send(JSON.stringify({
      type: "response", id: message.id, ok: true,
      result: {
        tabId, url: "https://example.com/",
        content: '- textbox "Test" [ref=' + ref + ']',
        refs: [{ ref, role: "textbox", name: "Test" }],
      },
    }));
  };
  extension.on("message", respond);
  try { await bridge.snapshot({ tabId }); }
  finally { extension.off("message", respond); }
}

interface WireMessage {
  type?: string;
  id?: string;
  operation?: string;
  deadlineAt?: string;
  [key: string]: unknown;
}

async function startAuthenticatedBridge(
  log?: (entry: Record<string, unknown>) => void,
  capabilities: readonly string[] = PERSONAL_BROWSER_CAPABILITIES.filter((capability) =>
    capability !== "chromeConfirmationV1" && capability !== "sharedScriptAccessV1"),
): Promise<{
  bridge: PersonalBrowserBridge;
  extension: WebSocket;
  token: string;
  port: number;
  close(): Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-personal-browser-"));
  temporaryRoots.push(root);
  const port = await reservePort();
  const bridge = await PersonalBrowserBridge.start({ stateRoot: root, port, ...(log ? { log } : {}) });
  const workerSource = await readFile(
    path.join(root, "browser", "personal-extension", "service-worker.js"),
    "utf8",
  );
  const token = /const BRIDGE_TOKEN = "([^"]+)";/u.exec(workerSource)?.[1];
  if (!token) throw new Error("Personal browser token was not materialized.");
  const extension = await connectExtension(port, token, capabilities);
  return {
    bridge,
    extension,
    token,
    port,
    async close() {
      if (extension.readyState < WebSocket.CLOSING) extension.close();
      await bridge.close();
    },
  };
}

async function connectExtension(
  port: number,
  token: string,
  capabilities: readonly string[] = PERSONAL_BROWSER_CAPABILITIES,
  extensionVersion = PERSONAL_BROWSER_EXTENSION_VERSION,
): Promise<WebSocket> {
  const extension = new WebSocket(
    `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
  );
  await new Promise<void>((resolve, reject) => {
    extension.once("open", () => resolve());
    extension.once("error", reject);
  });
  const acknowledged = nextWireMessage(
    extension,
    (message) => message.type === "hello-ack",
  );
  extension.send(JSON.stringify({
    type: "hello",
    protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
    extensionVersion,
    browser: "chrome",
    profile: "personal",
    capabilities: [...capabilities],
  }));
  await acknowledged;
  return extension;
}

function nextWireMessage(
  socket: WebSocket,
  predicate: (message: WireMessage) => boolean,
): Promise<WireMessage> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const message = JSON.parse(data.toString()) as WireMessage;
        if (!predicate(message)) return;
        cleanup();
        resolve(message);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before the expected message."));
    };
    const cleanup = () => {
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
  });
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to reserve a loopback port.");
  }
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
