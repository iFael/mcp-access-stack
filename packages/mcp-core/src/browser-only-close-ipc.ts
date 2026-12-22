import {
  encodeBrowserOnlyCloseSite, readBrowserOnlyCloseSite, type BrowserOnlyCloseCommand,
} from "./browser-only-lifecycle-close.js";

type Link = Readonly<{
  connected?: boolean | undefined;
  send?(message: object, callback: (error: Error | null) => void): boolean;
  on(event: string, listener: (value: unknown) => void): unknown;
  off(event: string, listener: (value: unknown) => void): unknown;
}>;
const REQUEST = "mcp:browser-only-site-close:exact-page";
const ACK = "mcp:browser-only-site-close:page-rules-retired";
const ENDED = ["disconnect", "error", "exit"] as const;

function read(value: unknown, type: string): string | null {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== 2 || !("type" in value) || !("wire" in value) ||
      value.type !== type || typeof value.wire !== "string" || value.wire.length > 4_096) return null;
  return value.wire;
}

/** This ACK proves only exact Page/rules retirement, not worker/supervisor
 * reap or OFF. The installed parent must observe those separately. */
export function retireBrowserOnlyPageOnChild(
  link: Link, command: BrowserOnlyCloseCommand, lifetime: AbortSignal,
): Promise<boolean> {
  const entered = Date.now();
  const wire = encodeBrowserOnlyCloseSite(command, entered);
  if (!wire || link.connected !== true || !link.send || lifetime.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let ended = false;
    const timer = setTimeout(stop, command.deadlineAtMs - entered);
    function finish(result: boolean) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      for (const event of ENDED) link.off(event, stop);
      link.off("message", receive);
      lifetime.removeEventListener("abort", stop);
      resolve(result);
    }
    function stop() { finish(false); }
    function receive(value: unknown) {
      const now = Date.now();
      if (!lifetime.aborted && link.connected === true && now >= entered &&
          now < command.deadlineAtMs && read(value, ACK) === wire) finish(true);
    }
    link.on("message", receive);
    for (const event of ENDED) link.on(event, stop);
    lifetime.addEventListener("abort", stop, { once: true });
    if (lifetime.aborted) { stop(); return; }
    try {
      if (link.send?.({ type: REQUEST, wire }, error => { if (error) stop(); }) !== true) stop();
    } catch { stop(); }
  });
}

/** Install only on the inherited installed Worker pipe. reserve atomically
 * fences data and returns a single closure for the exact owned selection.
 * finish resumes normal Worker shutdown even on lost ACK or timeout. */
export function bindBrowserOnlyPageRetirement(
  link: Link, workerLifetime: AbortSignal,
  reserve: (command: BrowserOnlyCloseCommand) => (() => Promise<boolean>) | null,
  finish: () => void,
): () => void {
  if (link.connected !== true || !link.send || workerLifetime.aborted) return () => {};
  let pending = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const event of ENDED) link.off(event, stop);
    link.off("message", receive);
    workerLifetime.removeEventListener("abort", stop);
    if (pending) finish();
  }
  function receive(value: unknown) {
    if (pending || stopped || workerLifetime.aborted || link.connected !== true) return;
    const entered = Date.now();
    const wire = read(value, REQUEST);
    const command = readBrowserOnlyCloseSite(wire, entered);
    if (!command) return;
    let retire;
    try { retire = reserve(command); } catch { return; }
    if (!retire) return;
    pending = true;
    timer = setTimeout(stop, Math.max(0, command.deadlineAtMs - Date.now()));
    void (async () => {
      try {
        const retired = await retire();
        const now = Date.now();
        if (!retired || stopped || workerLifetime.aborted || link.connected !== true ||
            now < entered || now >= command.deadlineAtMs) { stop(); return; }
        // Wait for IPC callback before letting expected last-group events
        // shut this Worker down. This is not proof that the parent got it.
        if (link.send?.({ type: ACK, wire }, stop) !== true) stop();
      } catch { stop(); }
    })();
  }
  link.on("message", receive);
  for (const event of ENDED) link.on(event, stop);
  workerLifetime.addEventListener("abort", stop, { once: true });
  if (workerLifetime.aborted) stop();
  return stop;
}
