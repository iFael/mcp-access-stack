import { EventEmitter } from "node:events";
import { describe, expect, it, jest } from "@jest/globals";
import type { Page } from "playwright";
import type { BrowserSnapshotResult } from "@vs-code-gpt/shared";
import { createBrowserOnlySemanticSnapshotReader } from "../../services/browser-only-semantic-snapshot.js";

const document = `- main:
  - heading "Approved report"
  - textbox "Search": private editable value
    - text: private descendant
  - paragraph: Visible total
`;

function fixture() {
  const ended = new AbortController();
  const selection = Object.freeze({ ownerScope: "owner-a", sessionId: "session-a", taskId: "task-a",
    tabId: "owned-tab", selectionRevision: 1, phase: "view-only-safe" as const, ended: ended.signal });
  let current: typeof selection | null = selection;
  let authorized = true;
  let protectedInputs = 0;
  let afterCapture = () => {};
  let snapshotText = document;
  const captured = jest.fn(async () => { afterCapture(); return snapshotText; });
  const frame = {};
  const events = new EventEmitter();
  const page = Object.assign(events, {
    url: () => "https://vm2-authorized.example/report?token=do-not-copy#private",
    isClosed: () => false,
    frames: () => [frame],
    mainFrame: () => frame,
    locator: (selector: string) => selector === "body" ? { ariaSnapshot: captured } : { count: async () => protectedInputs },
  }) as unknown as Page;
  const read = createBrowserOnlySemanticSnapshotReader({
    readSelection: () => current,
    authorizeSnapshot: approved => authorized && approved === selection,
    readExactPage: approved => approved === selection ? page : null,
  });
  const observe = async (input: unknown, signal: AbortSignal): Promise<BrowserSnapshotResult | null> => {
    let result: BrowserSnapshotResult | null = null;
    await read(input, signal, value => { result = value; return true; });
    return result;
  };
  return { read: observe, selection, ended, events, captured,
    deny: () => { authorized = false; },
    removeSelection: () => { current = null; },
    secretInput: () => { protectedInputs = 1; },
    onCapture: (hook: () => void) => { afterCapture = hook; },
    snapshotText: (value: string) => { snapshotText = value; } };
}

describe("VM2 in-process semantic snapshot", () => {
  it("reads only the exact selected Page and does not expose editable values, ref authority, or URL secrets", async () => {
    const x = fixture();
    const result = await x.read({ tabId: x.selection.tabId }, new AbortController().signal);
    expect(x.captured).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ tabId: x.selection.tabId, url: "https://vm2-authorized.example/report",
      content: '- main:\n  - heading "Approved report"\n  - paragraph: Visible total', refs: [], truncated: false });
    expect(x.events.listenerCount("framenavigated")).toBe(0);
  });

  it("never captures for another tab, an overridden binding, missing authority, or a credential input", async () => {
    const x = fixture();
    const lifetime = new AbortController().signal;
    await expect(x.read({ tabId: "other-tab" }, lifetime)).resolves.toBeNull();
    await expect(x.read({ tabId: x.selection.tabId, ownerScope: "other-owner" }, lifetime)).resolves.toBeNull();
    x.secretInput();
    await expect(x.read({ tabId: x.selection.tabId }, lifetime)).resolves.toBeNull();
    x.deny();
    await expect(x.read({ tabId: x.selection.tabId }, lifetime)).resolves.toBeNull();
    expect(x.captured).not.toHaveBeenCalled();
  });

  it("bounds the semantic output without returning link targets or action refs", async () => {
    const x = fixture();
    x.snapshotText("- main:\n  - link \"Visible link\":\n    - /url: \"https://example.test/private?token=never\"\n  - paragraph: " + "A".repeat(100));
    const result = await x.read({ tabId: x.selection.tabId, maxChars: 62 }, new AbortController().signal);
    expect(result?.content).not.toContain("token");
    expect(result?.content.length).toBe(62);
    expect(result).toMatchObject({ truncated: true, refs: [] });
  });

  it.each(["lease", "selection", "navigation", "authority"] as const)(
    "discards an otherwise available observation when %s ends during capture",
    async (change) => {
      const x = fixture();
      x.onCapture(() => {
        if (change === "lease") x.ended.abort();
        if (change === "selection") x.removeSelection();
        if (change === "navigation") x.events.emit("framenavigated", {});
        if (change === "authority") x.deny();
      });
      await expect(x.read({ tabId: x.selection.tabId }, new AbortController().signal)).resolves.toBeNull();
      expect(x.captured).toHaveBeenCalledTimes(1);
      expect(x.events.listenerCount("framenavigated")).toBe(0);
    },
  );
});
