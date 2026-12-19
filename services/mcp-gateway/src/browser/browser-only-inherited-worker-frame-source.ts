import type { ChildProcess } from "node:child_process";
import { createBrowserOnlyAuthoritySender, type BrowserOnlyInheritedGrant } from "@vs-code-gpt/shared";
import { readBrowserOnlyWorkerFrame } from "./browser-only-worker-frame-client.js";

type Channel = Parameters<typeof readBrowserOnlyWorkerFrame>[0];
type ClaimedFrame = Readonly<{
  grant: BrowserOnlyInheritedGrant;
  requestId: string;
  // This is the terminal signal of the admitted Edge stream/grant, not an HTTP timeout.
  lifetime: AbortSignal;
  stopViewer(): void;
}>;

/** OFF unless composed by the admitted B connector with its selected Worker
 * child. A durable Edge claim and the exact active B session are required at
 * this boundary. The ordinary Gateway BrowserExecutor never calls this. */
export function createBrowserOnlyInheritedWorkerFrameSource(
  child: ChildProcess,
  channel: Channel,
  isAdmittedClaim: (grant: BrowserOnlyInheritedGrant) => boolean,
) {
  let active: { grant: BrowserOnlyInheritedGrant; lifetime: AbortSignal } | undefined;
  const ipc = createBrowserOnlyAuthoritySender(child, candidate =>
    active?.grant === candidate && !active.lifetime.aborted && isAdmittedClaim(candidate));
  if (!ipc) return null;
  return Object.freeze({
    async read({ grant, requestId, lifetime, stopViewer }: ClaimedFrame): Promise<Uint8Array<ArrayBuffer> | null> {
      if (lifetime.aborted || !isAdmittedClaim(grant)) return null;
      if (active?.grant !== grant) {
        if (active && !active.lifetime.aborted) return null;
        active = { grant, lifetime };
        if (!await ipc.authorize(grant, lifetime)) return null;
        const permitted = ipc.signalFor(grant);
        if (!permitted) return null;
        permitted.addEventListener("abort", stopViewer, { once: true });
        if (permitted.aborted) { stopViewer(); return null; }
      } else if (active.lifetime !== lifetime) {
        return null;
      }
      const permitted = ipc.signalFor(grant);
      if (!permitted) return null;
      const stillCurrent = () => !lifetime.aborted && !permitted.aborted && ipc.signalFor(grant) === permitted;
      const jpeg = await readBrowserOnlyWorkerFrame(channel, {
        grantId: grant.grantId, requestId, signal: AbortSignal.any([permitted, lifetime]), isCurrent: stillCurrent,
      });
      return stillCurrent() ? jpeg : null;
    },
    close: ipc.close,
  });
}
