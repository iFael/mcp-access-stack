type DecodedFrame = Readonly<{
  close(): void;
}>;

type FirstFramePorts<Frame extends DecodedFrame> = Readonly<{
  revoked: AbortSignal;
  fetchFrame(signal: AbortSignal): Promise<Uint8Array | null>;
  decodeJpeg(jpeg: Uint8Array, signal: AbortSignal): Promise<Frame>;
  paint(frame: Frame): true;
  clear(): void;
}>;

const MAX_FIRST_FRAME_BYTES = 384 * 1024;

/**
 * One-shot first-frame guard for trusted browser-only (B) adapters.
 * The adapters own transport and the surface; this guard only observes local
 * revocation and bounds the bytes passed to the decoder, not transport reads.
 * Paint is synchronous and must not retain the decoded frame.
 */
export function createBrowserOnlyViewerRenderer<Frame extends DecodedFrame>(
  ports: FirstFramePorts<Frame>,
) {
  const { revoked, fetchFrame, decodeJpeg, paint, clear } = ports;
  const abort = new AbortController();
  let generation = 0;
  let started = false;

  const current = (run: number) =>
    run === generation && !revoked.aborted && !abort.signal.aborted;

  const invalidate = () => {
    if (abort.signal.aborted) return;
    generation++;
    revoked.removeEventListener("abort", invalidate);
    abort.abort();
    try {
      clear();
    } catch {
      // Revocation remains terminal even if the surface adapter cannot clear.
    }
  };

  if (revoked.aborted) {
    invalidate();
  } else {
    revoked.addEventListener("abort", invalidate, { once: true });
  }

  async function paintFirstFrame(): Promise<boolean> {
    const run = generation;
    if (started || !current(run)) return false;
    started = true;

    let frame: Frame | undefined;
    try {
      const jpeg = await fetchFrame(abort.signal);
      if (!current(run)) return false;
      if (!jpeg?.byteLength || jpeg.byteLength > MAX_FIRST_FRAME_BYTES) {
        invalidate();
        return false;
      }

      frame = await decodeJpeg(jpeg, abort.signal);
      if (!current(run)) return false;
      if (paint(frame) !== true) {
        invalidate();
        return false;
      }
      return current(run);
    } catch {
      invalidate();
      return false;
    } finally {
      try {
        frame?.close();
      } catch {
        // A release failure must not mask the paint or revocation result.
      }
    }
  }

  return Object.freeze({ paintFirstFrame, invalidate });
}
