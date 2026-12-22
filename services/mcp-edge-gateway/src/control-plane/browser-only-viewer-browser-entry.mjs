import { createBrowserOnlyViewerWireClient } from "./browser-only-viewer-client.ts";

const canvas = document.querySelector("#vm2-image");
const status = document.querySelector("#vm2-status");
const context = canvas?.getContext("2d");
const parts = new URL(location.href).pathname.split("/");
if (canvas && status && context && parts.length === 7 && parts[1] === "viewer" && parts[2] === "runtime") {
  const [runtimeId, browserEpoch, taskId, tabId] = parts.slice(3).map(decodeURIComponent);
  const binding = Object.freeze({ runtimeId, browserEpoch, taskId, tabId });
  let generation = 0;
  let active;
  let retry;
  const clearCanvas = () => {
    delete canvas.dataset.mcpVm2FrameCurrent;
    delete canvas.dataset.mcpVm2FrameDigest;
    context.clearRect(0, 0, canvas.width, canvas.height);
    status.textContent = "Visualização encerrada";
  };
  function stop() {
    generation++;
    clearTimeout(retry);
    active?.abort();
    clearCanvas();
  }
  async function decode(bytes) {
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),value=>value.toString(16).padStart(2,"0")).join("");
    const blob = new Blob([bytes], { type: "image/jpeg" });
    if (typeof createImageBitmap === "function") {
      const drawable = await createImageBitmap(blob);
      return { drawable, width: drawable.width, height: drawable.height, digest, close: () => drawable.close() };
    }
    return new Promise((resolve, reject) => {
      const image = new Image();
      const url = URL.createObjectURL(blob);
      const close = () => URL.revokeObjectURL(url);
      image.onload = () => resolve({ drawable: image, width: image.naturalWidth, height: image.naturalHeight, digest, close });
      image.onerror = () => { close(); reject(new Error("invalid JPEG")); };
      image.src = url;
    });
  }
  function open() {
    if (document.hidden) return;
    delete canvas.dataset.mcpVm2FrameCurrent;
    delete canvas.dataset.mcpVm2FrameDigest;
    const current = ++generation;
    active = new AbortController();
    const signal = active.signal;
    let painted = false;
    status.textContent = "Aguardando imagem";
    const viewer = createBrowserOnlyViewerWireClient({
      binding, expectedOrigin: location.origin, revoked: signal, continuous: true, automaticRetry: true,
      fetchFrameResponse: fetch.bind(globalThis), decodeJpeg: decode,
      paint(frame) {
        if (current !== generation || signal.aborted || document.hidden ||
            frame.width < 1 || frame.height < 1 || frame.width > 4096 || frame.height > 4096) return false;
        if (canvas.width !== frame.width || canvas.height !== frame.height) {
          canvas.width = frame.width;
          canvas.height = frame.height;
        }
        context.drawImage(frame.drawable, 0, 0);
        // Pointer UI eligibility only. The server and Child separately reauthorize every input.
        canvas.dataset.mcpVm2FrameDigest=frame.digest;
        canvas.dataset.mcpVm2FrameCurrent = "true";
        status.textContent = "Ao vivo · somente visualização";
        painted = true;
        return true;
      },
      clear() {
        if (current !== generation) return;
        clearCanvas();
        // Old bytes are gone. Only a new independently authenticated request
        // can obtain a new phase/grant. A denial/empty reply does not retry.
        if (painted && !signal.aborted && !document.hidden) {
          painted = false;
          retry = setTimeout(() => { if (current === generation && !signal.aborted) open(); }, 250);
        }
      },
    });
    void viewer.paintFirstFrame().catch(() => { if (current === generation) clearCanvas(); });
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else open(); });
  addEventListener("pagehide", stop, { once: true });
  open();
}
