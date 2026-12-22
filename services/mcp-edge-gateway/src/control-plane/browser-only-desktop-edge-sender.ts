import { parseBrowserOnlyDesktopWire, type BrowserOnlyDesktopWireRequest } from
  "../../../../packages/mcp-core/src/browser-only-desktop-input.js";

type Socket = Pick<WebSocket, "readyState" | "send"> & { readonly bufferedAmount?: number };
type Outcome = "applied" | "refused" | null;
const MAX_BUFFER = 4096;

/** Correlation only. Its caller is the exact B authority queue/wire selector.
 * Uncertain sends or lost acknowledgements never retry the input. */
export function createBrowserOnlyDesktopEdgeSender() {
  let pending: Readonly<{
    socket: Socket; command: BrowserOnlyDesktopWireRequest;
    live: () => boolean; finish: (status: Outcome) => void;
  }> | undefined;
  const receive = (socket: Socket, text: string): boolean => {
    const parsed = parseBrowserOnlyDesktopWire(text);
    if (parsed?.type !== "desktop-input-result") return false;
    const selected = pending;
    if (!selected || selected.socket !== socket ||
        selected.command.requestId !== parsed.requestId || selected.command.desktopId !== parsed.desktopId ||
        selected.command.sequence !== parsed.sequence) return true;
    selected.finish(selected.live() ? parsed.status : null);
    return true;
  };
  return Object.freeze({
    dispatch(socket: Socket, command: BrowserOnlyDesktopWireRequest, signal: AbortSignal,
      stillCurrent: () => boolean): Promise<Outcome> | null {
      const now = Date.now();
      const live = () => {
        try {
          const current = Date.now();
          return !signal.aborted && socket.readyState === 1 && current >= now && current < command.expiresAtMs &&
            (socket.bufferedAmount ?? 0) <= MAX_BUFFER && stillCurrent() === true && !signal.aborted &&
            socket.readyState === 1 && Date.now() < command.expiresAtMs;
        } catch { return false; }
      };
      const serialized = JSON.stringify(command);
      if (pending || !live() || parseBrowserOnlyDesktopWire(serialized, now)?.type !== "desktop-input") return null;
      const result = Promise.withResolvers<Outcome>();
      const abort = () => finish(null);
      const timer = setTimeout(abort, command.expiresAtMs - now);
      const finish = (value: Outcome) => {
        if (pending !== selected) return;
        pending = undefined;
        signal.removeEventListener("abort", abort);
        clearTimeout(timer);
        result.resolve(value);
      };
      const selected = Object.freeze({ socket, command, live, finish });
      pending = selected;
      signal.addEventListener("abort", abort, { once: true });
      if (!live()) { finish(null); return null; }
      try { socket.send(serialized); } catch { finish(null); }
      return result.promise;
    },
    receive,
    retire(socket: Socket, tabId?: string): void {
      const selected = pending;
      if (selected?.socket === socket && (tabId === undefined || selected.command.binding.tabId === tabId)) selected.finish(null);
    },
  });
}
