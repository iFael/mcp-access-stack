import {
  createBrowserOnlyPhaseSender, createBrowserOnlyPhaseWireChannel,
  type BrowserOnlyPhaseObservation, type BrowserOnlyPhaseRequest,
} from "../../../../packages/mcp-core/src/browser-only-phase-ipc.js";

/** One phase probe per exact opened receipt. Independently authenticated
 * viewers can share its short observation, never a credential or image. */
export function createBrowserOnlyViewerPhase(isConnected: () => boolean, write: (text: string) => boolean,
  lifetime: AbortSignal) {
  const channel = createBrowserOnlyPhaseWireChannel(isConnected, write);
  let active: { key: string; wait: Promise<BrowserOnlyPhaseObservation | null> } | undefined;
  const sender = createBrowserOnlyPhaseSender(channel.link, lifetime, candidate =>
    active?.key === JSON.stringify(candidate) && !lifetime.aborted && isConnected());
  if (!sender) return null;
  lifetime.addEventListener("abort", () => { active = undefined; }, { once: true });
  async function observe(scope: BrowserOnlyPhaseRequest, signal: AbortSignal): Promise<BrowserOnlyPhaseObservation | null> {
    if (lifetime.aborted || signal.aborted || !isConnected()) return null;
    const key = JSON.stringify(scope);
    if (active && active.key !== key) return null;
    if (!active) {
      const entry = { key, wait: Promise.resolve<BrowserOnlyPhaseObservation | null>(null) };
      active = entry;
      const retire = () => { if (active === entry) active = undefined; };
      entry.wait = sender!.observe(scope, lifetime).then(observed => {
        if (!observed || !observed.current() || active !== entry || lifetime.aborted) {
          observed?.close();
          retire();
          return null;
        }
        observed.ended.addEventListener("abort", retire, { once: true });
        if (observed.ended.aborted) { retire(); return null; }
        return observed;
      }).catch(() => { retire(); return null; });
    }
    const entry = active;
    // An HTTP cancellation must not close the second viewer's observation.
    const observed = await entry.wait;
    if (lifetime.aborted || signal.aborted || active !== entry || !observed?.current()) return null;
    const local = new AbortController();
    const ended = AbortSignal.any([lifetime, signal, local.signal, observed.ended]);
    return Object.freeze({ ended,
      current: () => ended.aborted ? null : observed.current(), close: () => local.abort() });
  }
  return { observe, receive: channel.receive } as const;
}
