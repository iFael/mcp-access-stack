import { describe, expect, it } from "@jest/globals";
import type { Page } from "playwright";
import { dispatchBrowserOnlyDesktopPageInput } from "../../services/browser-only-desktop-page-input.js";

type Event = Parameters<typeof dispatchBrowserOnlyDesktopPageInput>[0]["event"];
const click = { kind: "click", x: 18, y: 14, width: 600, height: 400 } as const;
const scroll = { kind: "scroll", x: 18, y: 14, width: 600, height: 400, deltaX: 0, deltaY: 60 } as const;

function fixture(options: { protected?: boolean; staleOnRead?: boolean; staleOnMove?: boolean; failAfterInput?: boolean } = {}) {
  let live = true;
  const calls: string[] = [];
  const controller = new AbortController();
  const page = {
    url: () => "https://permitted.example/page",
    isClosed: () => false,
    viewportSize: () => ({ width: 600, height: 400 }),
    evaluate: async () => {
      calls.push("inspect");
      if (options.staleOnRead) live = false;
      return !options.protected;
    },
    mouse: {
      click: async (x: number, y: number) => {
        calls.push(`click:${x}:${y}`);
        if (options.failAfterInput) throw new Error("simulated delivery uncertainty");
      },
      move: async () => { calls.push("move"); if (options.staleOnMove) controller.abort(); },
      wheel: async () => { calls.push("wheel"); },
    },
    keyboard: {
      press: async (key: string) => { calls.push("key:" + key); },
      insertText: async (text: string) => { calls.push("text:" + text); },
    },
  } as unknown as Page;
  const other = {} as Page;
  const args = (event: Event) => ({
    event, signal: controller.signal, expiresAtMs: Date.now() + 1_000,
    readPage: () => live ? page : other,
    stillAuthorized: () => live,
  });
  return { args, calls, controller };
}

describe("B desktop action at the owned Page boundary", () => {
  it("uses the exact Page and finite ordinary inputs", async () => {
    const f = fixture();
    expect(await dispatchBrowserOnlyDesktopPageInput(f.args(click))).toBe("applied");
    expect(await dispatchBrowserOnlyDesktopPageInput(f.args({ kind: "key", key: "ArrowDown" }))).toBe("applied");
    expect(f.calls).toEqual(["inspect", "click:18:14", "inspect", "key:ArrowDown"]);
  });

  it("refuses before applying input to protected, changed or differently sized Page", async () => {
    const protectedPage = fixture({ protected: true });
    expect(await dispatchBrowserOnlyDesktopPageInput(protectedPage.args(click))).toBe("refused");
    expect(protectedPage.calls).toEqual(["inspect"]);
    const stale = fixture({ staleOnRead: true });
    expect(await dispatchBrowserOnlyDesktopPageInput(stale.args({ kind: "text", text: "test" }))).toBe("refused");
    expect(stale.calls).toEqual(["inspect"]);
    const resized = fixture();
    expect(await dispatchBrowserOnlyDesktopPageInput(resized.args({ ...click, width: 800 }))).toBe("refused");
    expect(resized.calls).toEqual([]);
  });

  it("returns uncertain for a started action whose selected Page ends or transport fails", async () => {
    const revoked = fixture({ staleOnMove: true });
    expect(await dispatchBrowserOnlyDesktopPageInput(revoked.args(scroll))).toBe("uncertain");
    expect(revoked.calls).toEqual(["inspect", "move"]);
    const uncertain = fixture({ failAfterInput: true });
    expect(await dispatchBrowserOnlyDesktopPageInput(uncertain.args(click))).toBe("uncertain");
    expect(uncertain.calls).toEqual(["inspect", "click:18:14"]);
  });
});
