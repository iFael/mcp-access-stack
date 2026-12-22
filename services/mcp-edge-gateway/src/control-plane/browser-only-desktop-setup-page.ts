import { browserOnlyDesktopSetupClient } from "./browser-only-desktop-client.js";
import { BROWSER_ONLY_DESKTOP_SETUP_PATH } from "./browser-only-desktop-route.js";
import { readBrowserOnlyEnrollmentRoutePolicy, type BrowserOnlyEnrollmentRouteEnv } from "./browser-only-enrollment-route.js";
import type { BrowserOnlyEnrollmentSlotPolicy } from "./runtime.js";

type DesktopEnvironment = BrowserOnlyEnrollmentRouteEnv & { MCP_BROWSER_ONLY_WATCH_ENABLED?: string };
export function readBrowserOnlyDesktopSetupSlot(env: DesktopEnvironment): BrowserOnlyEnrollmentSlotPolicy | null {
  if (env.MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED !== "true" ||
      env.MCP_BROWSER_ONLY_WATCH_ENABLED !== "true" || env.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED !== "true") return null;
  const enrollment = readBrowserOnlyEnrollmentRoutePolicy(env);
  return enrollment?.policy.deploymentIngress?.stillConfigured() ? enrollment.policy.slot : null;
}

export function readBrowserOnlyDesktopOrigin(env: DesktopEnvironment): string | null {
  return readBrowserOnlyDesktopSetupSlot(env)?.origin ?? null;
}

/** The public Worker and account DO both reject before any body or cookie
 * is parsed. Accepted GETs may only render the neutral same-origin shell. */
export function acceptsBrowserOnlyDesktopSetup(request: Request, origin: string | null): boolean {
  try {
    const url = new URL(request.url);
    return !!origin && !request.signal.aborted && url.protocol === "https:" && url.origin === origin &&
      url.pathname === BROWSER_ONLY_DESKTOP_SETUP_PATH && !url.search && !url.hash &&
      !request.headers.has("authorization") &&
      (request.method === "GET" || request.method === "POST" && request.headers.get("origin") === origin &&
        request.headers.get("sec-fetch-site") === "same-origin");
  } catch { return false; }
}

/** First-party, one-time desktop enrollment. Not the former device panel.
 * View-only browsers hide pairing, and the server still requires owner auth. */
export function renderBrowserOnlyDesktopSetupPage(signedIn: boolean): Response {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const prompt = signedIn
    ? `<form method="post" action="${BROWSER_ONLY_DESKTOP_SETUP_PATH}" data-mcp-vm2-desktop-pair hidden>
<label>Senha do proprietário <input name="desktop_owner_password" type="password"
 autocomplete="current-password" maxlength="2048" required></label>
<button type="submit" value="pair">Autorizar este navegador</button>
<button type="submit" value="revoke">Revogar o controle</button></form>
<p role="status" data-mcp-vm2-desktop-message>Use o navegador do PC que quer autorizar.</p>
<script nonce="${nonce}">${browserOnlyDesktopSetupClient}</script>`
    : `<p>Entre neste PC para autorizar o controle uma vez.</p>
<form method="post" action="${BROWSER_ONLY_DESKTOP_SETUP_PATH}" id="vm2-desktop-sign-in" hidden>
<input type="hidden" name="action" value="login">
<label>Senha do proprietário <input name="owner_password" type="password" autocomplete="current-password" maxlength="2048" required></label>
<button type="submit">Entrar</button></form>
<script nonce="${nonce}">if(isSecureContext&&matchMedia("(pointer:fine)").matches){document.getElementById("vm2-desktop-sign-in").hidden=false}</script>`;
  return new Response(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Controle da aba da VM2</title></head>
<body><main><h1>Controle da aba da VM2</h1><p>Essa autorização vale para este navegador. No iPhone, o acompanhamento é só de visualização.</p>
${prompt}</main></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "referrer-policy": "same-origin", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` },
  });
}
