import { browserOnlyViewerScript } from "./browser-only-viewer-browser-bundle.js";
import { browserOnlyDesktopWatchClient } from "./browser-only-desktop-client.js";
import { BROWSER_ONLY_DESKTOP_SETUP_PATH } from "./browser-only-desktop-route.js";

const title = "Chromium na nuvem";
const style = ":root{color-scheme:dark;font-family:system-ui,sans-serif}body{margin:0;background:#111217;color:#fff}main{max-width:75rem;margin:auto;padding:clamp(.75rem,3vw,2rem)}h1{font-size:1.35rem}p{color:#c4c8d0}canvas{display:block;background:#090a0e;width:auto;height:auto;max-width:100%;max-height:80dvh;margin:auto;object-fit:contain}form{display:grid;gap:.75rem;max-width:25rem}button,input{font:inherit;padding:.7rem;border-radius:.35rem}button{cursor:pointer}";
type DesktopPageAssets = Readonly<{ origin: string }>;
function readDesktopSocketOrigin(desktop?: DesktopPageAssets): string | undefined {
  if (!desktop) return undefined;
  try {
    const url = new URL(desktop.origin);
    return url.protocol === "https:" && url.origin === desktop.origin ? "wss://" + url.host : undefined;
  } catch { return undefined; }
}
const desktopUi = '<p><a data-mcp-vm2-desktop-link hidden target="_blank" rel="noopener noreferrer" href="' +
  BROWSER_ONLY_DESKTOP_SETUP_PATH + '">Autorizar o controle neste PC</a>' +
  '<button type="button" data-mcp-vm2-control hidden>Ativar ou encerrar o controle</button></p>' +
  '<p role="status" data-mcp-vm2-control-status></p>';
function safeEmbeddedScript(script: string) {
  return script.replace(/<\/script/giu, "<\\/script");
}

// A Strict cookie is not sent on a cross-site entry. This read starts only
// after the exact same-origin page is loaded. It never sets a cookie or grants
// anything, and a denied probe leaves the ordinary sign-in form in place.
const WATCH_READY = "x-mcp-vm2-watch-ready";
const resumeExistingWatch = 'fetch(location.pathname,{credentials:"same-origin",redirect:"error",cache:"no-store"}).then(r=>{void r.body?.cancel();if(r.ok&&r.headers.get("' + WATCH_READY + '")==="1")location.replace(location.pathname)}).catch(()=>{});';

export function renderBrowserOnlyWatchPage(signedIn: boolean, desktop?: DesktopPageAssets, crossSiteEntry = false): Response {
  const nonce = crypto.randomUUID();
  const desktopOrigin = signedIn ? readDesktopSocketOrigin(desktop) : undefined;
  const html = signedIn ? '<p id="vm2-status" role="status">Aguardando imagem</p><canvas id="vm2-image" data-mcp-vm2-frame width="1" height="1" aria-label="Imagem ao vivo da aba autorizada"></canvas>' +
    (desktopOrigin ? desktopUi : "") :
    '<p>Entre na sua conta para acompanhar esta aba.</p><form method="post"><input type="hidden" name="action" value="watch"><label for="owner_password">Senha da conta</label><input id="owner_password" name="owner_password" type="password" autocomplete="current-password" required maxlength="1024"><button type="submit">Acompanhar ao vivo</button></form>';
  const scripts = signedIn ? '<script nonce="' + nonce + '">' + safeEmbeddedScript(browserOnlyViewerScript) + '</script>' +
    (desktopOrigin ? '<script nonce="' + nonce + '">' + safeEmbeddedScript(browserOnlyDesktopWatchClient) + '</script>' : '') :
    (crossSiteEntry ? '<script nonce="' + nonce + '">' + resumeExistingWatch + '</script>' : '');
  return new Response('<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    title + '</title><style nonce="' + nonce + '">' + style + '</style></head><body><main><h1>' + title + '</h1>' + html + '</main>' + scripts + '</body></html>', {
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store, no-transform",
      "referrer-policy": signedIn ? "no-referrer" : "same-origin", [WATCH_READY]: signedIn ? "1" : "0",
      "content-security-policy": "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
        "'; connect-src 'self'" + (desktopOrigin ? " " + desktopOrigin : "") +
        "; img-src blob:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    },
  });
}
