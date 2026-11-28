import {
  CREDENTIAL_HANDOFF_MAX_BYTES, parseCredentialInput,
  type CredentialInputRequest,
} from "@mcp-access-stack/edge-protocol";

export const CREDENTIAL_PAGE = "/admin/devices/credentials";
export const CREDENTIAL_DATA = CREDENTIAL_PAGE + "/input";

export type CredentialInputRelay = (
  request: Request, ownerUserId: string, input: CredentialInputRequest,
) => Promise<Response>;

// Bound actual streamed bytes, not just Content-Length. Never reflect input
// values in errors or let a caller choose the authenticated owner.
export async function readCredentialInput(request: Request): Promise<CredentialInputRequest | null> {
  if ((request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > CREDENTIAL_HANDOFF_MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return parseCredentialInput(JSON.parse(text));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

// This is an owner-only, unshared browser page. Do not open it in an MCP-owned
// tab. Runtime registration remains a separate gate from this input surface.
export function credentialInputPage(): string {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MCP V3 — Entrada segura</title><style nonce="__CSP_NONCE__">
:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#09090b;color:#fafafa}
main{max-width:580px;margin:48px auto;padding:24px;border:1px solid #27272a;border-radius:12px}
label{display:block;margin:18px 0 6px}input,button{box-sizing:border-box;font:inherit;padding:12px;border:1px solid #52525b;border-radius:7px;background:#18181b;color:inherit}
input{width:100%}button{margin-top:12px}button:disabled,input:disabled{opacity:.5}
p,dt{color:#a1a1aa}dd{margin:0 0 12px;overflow-wrap:anywhere}
</style></head><body><main>
<h1>Qualificação da entrada segura</h1>
<p><strong>Somente teste sintético. Não insira nenhuma credencial real.</strong> Valor de teste: <code>mcp-v3-synthetic-credential-qualification</code>.</p>
<p>Use somente uma aba pessoal que não esteja compartilhada com o MCP. Nunca cole a credencial no chat, no terminal controlado pelo agente ou em uma aba MCP.</p>
<label for="ticket">Identificador do pedido</label><input id="ticket" autocomplete="off" spellcheck="false" maxlength="36">
<button id="inspect" type="button">Consultar pedido</button>
<dl><dt>Workspace</dt><dd id="workspace">—</dd><dt>Provedor</dt><dd id="provider">—</dd><dt>Operação autorizada</dt><dd id="operation">—</dd><dt>Consumidor</dt><dd id="consumer">—</dd></dl>
<label for="secret">Credencial</label><input id="secret" type="password" autocomplete="off" spellcheck="false" maxlength="16384" disabled>
<button id="submit" type="button" disabled>Entregar credencial cifrada</button>
<p id="status" role="status" aria-live="polite">Consulte um pedido existente.</p>
<p>Entregar não executa a operação. O consumidor autorizado fará isso separadamente.</p>
<a href="/admin/devices">Voltar ao painel</a>
<script nonce="__CSP_NONCE__">${CREDENTIAL_INPUT_SCRIPT}</script></main></body></html>`;
}

// Keep the browser-side value outside the MCP protocol. Web Crypto uses the
// same P-256/HKDF/AES-GCM contract as the Oracle broker.
export const CREDENTIAL_INPUT_SCRIPT = String.raw`"use strict";
(() => {
  const byId = id => document.getElementById(id);
  const field = byId("secret"), ticket = byId("ticket");
  const inspect = byId("inspect"), submit = byId("submit"), status = byId("status");
  let challenge, expiryTimer, busy = false, generation = 0;
  function clear() {
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    field.value = ""; field.disabled = true; submit.disabled = true; challenge = undefined;
  }
  function describe(binding) {
    byId("workspace").textContent = binding?.workspaceId || "—";
    byId("provider").textContent = binding?.provider || "—";
    byId("operation").textContent = binding?.operationId || "—";
    byId("consumer").textContent = binding?.consumer || "—";
  }
  const decode = value => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const encode = value => btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  async function request(body) {
    const response = await fetch("/admin/devices/credentials/input", {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    if (!response.ok) throw Error("unavailable");
    return response.json();
  }
  ticket.addEventListener("input", () => { generation++; clear(); describe(); status.textContent = "Consulte o pedido."; });
  inspect.addEventListener("click", async () => {
    if (busy) return;
    clear(); describe();
    const id = ticket.value.trim();
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
      status.textContent = "Identificador inválido."; return;
    }
    const current = ++generation;
    busy = true; inspect.disabled = true;
    try {
      const result = await request({ action: "inspect", id });
      if (generation !== current) return;
      describe(result.binding);
      if (result.state === "awaiting_input" && result.challenge?.id === id &&
          Number.isSafeInteger(result.challenge.expiresAt) && result.challenge.expiresAt > Date.now()) {
        challenge = result.challenge;
        expiryTimer = setTimeout(() => {
          clear();
          status.textContent = "Pedido expirado. Consulte novamente.";
        }, Math.max(0, Math.min(300000, challenge.expiresAt - Date.now())));
        field.disabled = false; submit.disabled = false;
        status.textContent = "Confira o destinatário e insira a credencial.";
      } else {
        status.textContent = "Pedido indisponível para entrada. Consulte o estado da operação.";
      }
    } catch { status.textContent = "Não foi possível consultar o pedido."; }
    finally { busy = false; inspect.disabled = false; }
  });
  submit.addEventListener("click", async () => {
    if (busy || !challenge || challenge.expiresAt <= Date.now() || !field.value) {
      clear(); status.textContent = "Pedido expirado ou credencial ausente. Consulte novamente."; return;
    }
    if (field.value !== "mcp-v3-synthetic-credential-qualification") {
      field.value = "";
      status.textContent = "Somente o valor sintético de qualificação é aceito.";
      return;
    }
    const selected = challenge;
    const current = ++generation;
    const secret = new TextEncoder().encode(field.value);
    clear(); busy = true; inspect.disabled = true; ticket.disabled = true;
    let shared, encrypted;
    try {
      if (secret.byteLength > 16384) throw Error("invalid_length");
      const subtle = crypto.subtle;
      const server = await subtle.importKey("spki", decode(selected.publicKey), { name:"ECDH", namedCurve:"P-256" }, false, []);
      const keys = await subtle.generateKey({ name:"ECDH", namedCurve:"P-256" }, false, ["deriveBits"]);
      shared = new Uint8Array(await subtle.deriveBits({ name:"ECDH", public:server }, keys.privateKey, 256));
      const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const context = new TextEncoder().encode(selected.context);
      const aes = await subtle.deriveKey({ name:"HKDF", hash:"SHA-256", salt:decode(selected.salt), info:context }, base,
        { name:"AES-GCM", length:256 }, false, ["encrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      encrypted = new Uint8Array(await subtle.encrypt({ name:"AES-GCM", iv, additionalData:context, tagLength:128 }, aes, secret));
      const publicKey = encode(await subtle.exportKey("spki", keys.publicKey));
      if (generation !== current || selected.expiresAt <= Date.now()) throw Error("expired");
      const result = await request({ action:"submit", id:selected.id, envelope:{
        publicKey, iv:encode(iv), ciphertext:encode(encrypted.subarray(0,-16)), tag:encode(encrypted.subarray(-16))
      }});
      status.textContent = result.state === "ready"
        ? "Credencial entregue. A operação ainda não foi executada."
        : "Pedido não está aguardando entrada. Consulte o estado da operação.";
    } catch {
      status.textContent = "Entrega não confirmada. Consulte o mesmo pedido; não reenvie automaticamente.";
    } finally {
      secret.fill(0); shared?.fill(0); encrypted?.fill(0);
      clear(); busy = false; ticket.disabled = false; inspect.disabled = false;
    }
  });
  addEventListener("pagehide", () => { generation++; clear(); });
})();`;
