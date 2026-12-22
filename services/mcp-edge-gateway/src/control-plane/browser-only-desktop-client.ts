/** First-party assets for a trusted operator's own dedicated desktop.
 * A non-extractable CryptoKey is stored in this browser profile's IndexedDB;
 * this is not a hardware or OS attestation. No UA grants capability. */
const keyStore = String.raw`
const desktopDb = "mcp-vm2-desktop-v1";
const desktopStore = "credential";
const desktopKey = "auxiliary";
const desktopUpdateTopic = "mcp-vm2-desktop-credential-v1";
const refreshLocalCredential = "refresh";
function desktopUpdates() {
  try {
    return typeof BroadcastChannel === "function" ? new BroadcastChannel(desktopUpdateTopic) : null;
  } catch { return null; }
}
const toHex = bytes => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2,"0")).join("");
const localCryptoOK = () => isSecureContext && typeof indexedDB === "object" && typeof crypto.subtle === "object";
const keyOK = key => Boolean(key && key.privateKey?.type === "private" && key.privateKey.extractable === false &&
  key.privateKey.algorithm?.name === "ECDSA" && key.privateKey.algorithm?.namedCurve === "P-256" &&
  key.privateKey.usages.length === 1 && key.privateKey.usages[0] === "sign" &&
  key.publicKey?.type === "public" && key.publicKey.algorithm?.name === "ECDSA" && key.publicKey.algorithm?.namedCurve === "P-256");
function dbRequest(mode, select) {
  return new Promise((resolve, reject) => {
    if (!localCryptoOK()) { reject(); return; }
    const db = indexedDB.open(desktopDb, 1);
    db.onerror = db.onblocked = () => reject();
    db.onupgradeneeded = () => db.result.createObjectStore(desktopStore);
    db.onsuccess = () => {
      const link = db.result;
      try {
        const tx = link.transaction(desktopStore, mode);
        const op = select(tx.objectStore(desktopStore));
        tx.oncomplete = () => { link.close(); resolve(op.result); };
        tx.onerror = tx.onabort = () => { link.close(); reject(); };
      } catch { link.close(); reject(); }
    };
  });
}
const readDesktop = () => dbRequest("readonly", store => store.get(desktopKey));
const writeDesktop = record => dbRequest("readwrite", store => store.put(record, desktopKey));
const deleteDesktop = () => dbRequest("readwrite", store => store.delete(desktopKey));
async function signDesktop(key, statement, purpose, id, deadline) {
  if (!keyOK(key) || typeof statement !== "string" || statement.length < 64 || statement.length > 2048) throw Error();
  const fields = JSON.parse(statement);
  if (!Array.isArray(fields) || fields.length !== 7 || JSON.stringify(fields) !== statement ||
      fields[0] !== "mcp-vm2-desktop-control-v1" || fields[1] !== purpose || fields[2] !== location.origin ||
      fields[3] !== id || fields[6] !== deadline || !Number.isSafeInteger(deadline) || Date.now() >= deadline) throw Error();

  return toHex(await crypto.subtle.sign({ name:"ECDSA", hash:"SHA-256" }, key.privateKey, new TextEncoder().encode(statement)));
}
`;

export const browserOnlyDesktopWatchClient = String.raw`
(() => {
` + keyStore + String.raw`
const toggle = document.querySelector("[data-mcp-vm2-control]");
const pairing = document.querySelector("[data-mcp-vm2-desktop-link]");
const canvas = document.querySelector("canvas[data-mcp-vm2-frame]");
const info = document.querySelector("[data-mcp-vm2-control-status]");
if (!(toggle instanceof HTMLButtonElement) || !(canvas instanceof HTMLCanvasElement) || !info ||
    !localCryptoOK() || !matchMedia("(pointer:fine)").matches) return;
let device;
let socket;
let ready = false;
let pending = false;
let sequence = 0;
let lastFrameDigest;
let frameDigestRequired;
let armed;
let refreshTimer;
const status = value => { info.textContent = value; };
// This is only a local, previously explicit control gesture. Every refresh
// still requires the server's actual current owner/watch/paired-key PoP.
const canContinue = expected => armed === expected && !!expected && !document.hidden &&
  keyOK(device) && keyOK(expected.paired) && device.revision === expected.revision &&
  Date.now() < expected.until && matchMedia("(pointer:fine)").matches;
const clearSocket = () => {
  const current = socket;
  socket = null; ready = false; pending = false; sequence = 0; lastFrameDigest = undefined; frameDigestRequired = undefined;
  try { current?.close(); } catch {}
  canvas.tabIndex = -1;
  delete canvas.dataset.mcpVm2ControlIdle;
};
const stop = () => {
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  armed = undefined;
  clearSocket();
  toggle.textContent = "Controlar e exibir esta aba";
  status("Controle encerrado. O acompanhamento continua.");
};
function offer(event) {
  if (!canContinue(armed) || !ready || pending || !socket || socket.readyState !== WebSocket.OPEN ||
      canvas.dataset.mcpVm2FrameCurrent !== "true") return false;
  if (sequence >= 65535) { stop(); return false; }
  // Only the authenticated native control handshake requires the newly
  // stamped, one-use frame witness. Legacy B JPEGs can legitimately repeat
  // byte-for-byte while the page is idle; its existing input gate remains.
  if (typeof frameDigestRequired !== "boolean") return false;
  let input=event;
  if (frameDigestRequired) {
    const digest=canvas.dataset.mcpVm2FrameDigest;
    if(typeof digest!=="string" || !/^[a-f0-9]{64}$/u.test(digest) || digest===lastFrameDigest) return false;
    lastFrameDigest=digest;
    input={...event,frameDigest:digest};
  }
  pending = true;
  delete canvas.dataset.mcpVm2ControlIdle;
  try { socket.send(JSON.stringify({ type:"input", sequence:++sequence, event:input })); return true; }
  catch { stop(); return false; }
}
function point(event) {
  const rect = canvas.getBoundingClientRect();
  const width = canvas.width; const height = canvas.height;
  if (!(rect.width > 0 && rect.height > 0 && width > 0 && height > 0 && width <= 16384 && height <= 16384)) return null;
  const x = Math.floor((event.clientX - rect.left) * width / rect.width);
  const y = Math.floor((event.clientY - rect.top) * height / rect.height);
  return x >= 0 && x < width && y >= 0 && y < height ? { x, y, width, height } : null;
}
const unmodified = event => !event.altKey && !event.ctrlKey && !event.metaKey;
function startControl(expected) {
  if (!canContinue(expected) || socket) { stop(); return; }
  const endpoint = new URL(location.pathname + "/desktop", location.origin);
  endpoint.protocol = "wss:";
  let current;
  try { current = new WebSocket(endpoint); } catch { stop(); return; }
  socket = current;
  const paired = expected.paired;
  let pendingProof = false;
  toggle.textContent = "Encerrar o controle";
  status("Verificando o controle deste PC…");
  current.addEventListener("close", event => {
    if (socket !== current) return;
    // Only the authenticated server's planned native expiry, while no input
    // is outstanding, may prompt a fresh handshake on the same paired key.
    // No retries after a refusal, uncertain input, failed proof or error.
    const cleanRefresh = event.wasClean && event.code === 4001 && event.reason === "refresh control" &&
      ready && !pending && canContinue(expected);
    if (!cleanRefresh) { stop(); return; }
    clearSocket();
    status("Renovando o controle autorizado deste PC…");
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (canContinue(expected)) startControl(expected);
      else stop();
    }, 500);
  });
  current.addEventListener("error", () => { if (socket === current) stop(); });
  current.addEventListener("message", async message => {
    if (socket !== current) return;
    try {
      if (typeof message.data !== "string" || message.data.length > 4096) { stop(); return; }
      const m = JSON.parse(message.data);
      if (m.type === "challenge" && !ready && !pendingProof && typeof m.id === "string" &&
          Number.isSafeInteger(m.expiresAtMs) && Date.now() < m.expiresAtMs) {
        pendingProof = true;
        if (!canContinue(expected)) { stop(); return; }
        const signature = await signDesktop(paired, m.statement, "control", m.id, m.expiresAtMs);
        if (socket !== current) return;
        if (!canContinue(expected) || Date.now() >= m.expiresAtMs || current.readyState !== WebSocket.OPEN) { stop(); return; }
        current.send(JSON.stringify({ type:"proof", id:m.id, signature }));
      } else if (m.type === "ready" && !ready && pendingProof) {
        if (!canContinue(expected) || typeof m.frameDigestRequired !== "boolean") { stop(); return; }
        frameDigestRequired = m.frameDigestRequired;
        // Native requires a fresh painted witness after each proof. Legacy
        // remains on the independently authorized current-page input gate.
        lastFrameDigest = frameDigestRequired ? canvas.dataset.mcpVm2FrameDigest : undefined;
        ready = true; canvas.tabIndex = 0;
        toggle.textContent = "Encerrar o controle";
        canvas.dataset.mcpVm2ControlIdle = "true";
        status("Controle ativo neste PC. Selecione a imagem para usar o teclado.");
      } else if (m.type === "applied" && ready && pending && m.sequence === sequence) {
        pending = false;
        canvas.dataset.mcpVm2ControlIdle = "true";
      } else stop();
    } catch { if (socket === current) stop(); }
  });
}
toggle.addEventListener("click", event => {
  if (!event.isTrusted || !keyOK(device) || document.hidden) return;
  if (armed) { stop(); return; }
  // A watch-only session never starts control or creates a paired key.
  armed = Object.freeze({ revision:device.revision, paired:device,
    until:Date.now()+60*60*1000 });
  startControl(armed);
});
canvas.addEventListener("click", event => {
  if (!event.isTrusted || !unmodified(event) || event.shiftKey || event.button !== 0) return;
  const at = point(event);
  if (at && offer({ kind:"click", ...at })) { canvas.focus(); event.preventDefault(); }
});
canvas.addEventListener("wheel", event => {
  if (!event.isTrusted || !unmodified(event) || event.shiftKey || !ready) return;
  const at = point(event);
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.height : 1;
  const deltaX = Math.max(-1200, Math.min(1200, Math.round(event.deltaX * scale)));
  const deltaY = Math.max(-1200, Math.min(1200, Math.round(event.deltaY * scale)));
  if (at && (deltaX || deltaY) && offer({ kind:"scroll", ...at, deltaX, deltaY })) event.preventDefault();
}, { passive:false });
const navigation = new Set(["ArrowDown","ArrowLeft","ArrowRight","ArrowUp","Backspace","Delete","End","Enter","Escape","Home","PageDown","PageUp","Tab"]);
canvas.addEventListener("keydown", event => {
  if (!event.isTrusted || event.isComposing || !unmodified(event) || document.activeElement !== canvas || !ready) return;
  if (navigation.has(event.key) && !event.shiftKey && event.key !== "Tab") {
    if (offer({ kind:"key", key:event.key })) event.preventDefault();
  } else if (Array.from(event.key).length === 1 && !/[\p{Cc}\p{Cs}]/u.test(event.key)) {
    if (offer({ kind:"text", text:event.key })) event.preventDefault();
  }
});
let refreshSerial = 0;
const refreshDevice = () => {
  const refresh = ++refreshSerial;
  const useLocalRecord = value => {
    if (refresh !== refreshSerial) return;
    const paired = keyOK(value) && Number.isSafeInteger(value.revision) && value.revision > 0;
    if (!paired || (device && value.revision !== device.revision)) stop();
    device = paired ? value : undefined;
    toggle.hidden = !paired;
    if (pairing instanceof HTMLAnchorElement) pairing.hidden = paired;
  };
  void readDesktop().then(useLocalRecord, () => useLocalRecord(null));
};
const updates = desktopUpdates();
updates?.addEventListener("message", event => {
  if (event.data === refreshLocalCredential) refreshDevice();
});
window.addEventListener("pagehide", () => { ++refreshSerial; updates?.close(); stop(); });
window.addEventListener("focus", refreshDevice);
document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else refreshDevice(); });
refreshDevice();
})();
`;

/** Render only under the authenticated /setup/vm2 session with a nonce. Form
 * input remains local and password is used once, not retained in a browser key. */
export const browserOnlyDesktopSetupClient = String.raw`
(() => {
` + keyStore + String.raw`
const form = document.querySelector("form[data-mcp-vm2-desktop-pair]");
const info = document.querySelector("[data-mcp-vm2-desktop-message]");
if (!(form instanceof HTMLFormElement) || !info || !localCryptoOK() || !matchMedia("(pointer:fine)").matches) return;
const passwordInput = form.querySelector('input[name="desktop_owner_password"]');
if (!(passwordInput instanceof HTMLInputElement)) return;
const setup = "/setup/vm2/desktop";
let busy = false;
const say = value => { info.textContent = value; };
function announceLocalCredentialChanged() {
  const updates = desktopUpdates();
  // This is only a same-origin prompt to re-read local state. It carries no
  // credential, session identifier, permission decision or command.
  try { updates?.postMessage(refreshLocalCredential); } catch {} finally { updates?.close(); }
}
async function post(value) {
  const response = await fetch(setup, { method:"POST", credentials:"same-origin", redirect:"error", cache:"no-store",
    headers:{ "content-type":"application/json" }, body:JSON.stringify(value) });
  if (response.status !== 200) throw Error();
  return response.json();
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!event.isTrusted || busy || !passwordInput.value) return;
  const action = event.submitter?.getAttribute("value");
  if (action !== "pair" && action !== "revoke") return;
  let password = passwordInput.value;
  passwordInput.value = "";
  busy = true;
  try {
    let key = await readDesktop();
    if (action === "revoke") {
      if (!keyOK(key) || !Number.isSafeInteger(key.revision) || key.revision < 1) throw Error();
      const result = await post({action:"revoke", expectedRevision:key.revision, choice:"revoke-this-desktop", password});
      if (result.revoked !== true) throw Error();
      await deleteDesktop();
      announceLocalCredentialChanged();
      say("Controle revogado.");
      return;
    }
    if (!keyOK(key)) {
      const pair = await crypto.subtle.generateKey({ name:"ECDSA", namedCurve:"P-256" }, false, ["sign","verify"]);
      await writeDesktop(pair);
      key = await readDesktop();
    }
    if (!keyOK(key)) throw Error();
    const publicKey = toHex(await crypto.subtle.exportKey("raw", key.publicKey));
    const next = await post({ action:"begin", publicKey });
    if (typeof next.id !== "string" || !Number.isSafeInteger(next.nextRevision) ||
        !Number.isSafeInteger(next.expiresAtMs) || Date.now() >= next.expiresAtMs) throw Error();
    const signature = await signDesktop(key, next.statement, "pair", next.id, next.expiresAtMs);
    const result = await post({ action:"confirm", id:next.id, signature, choice:"approve-this-desktop", password });
    if (result.approved !== true) throw Error();
    await writeDesktop({publicKey:key.publicKey,privateKey:key.privateKey,revision:next.nextRevision});
    announceLocalCredentialChanged();
    say("Controle autorizado neste navegador.");
  } catch { say("Não foi possível confirmar o controle neste navegador."); }
  finally { password = ""; busy = false; }
});
form.hidden = false;
})();
`;
