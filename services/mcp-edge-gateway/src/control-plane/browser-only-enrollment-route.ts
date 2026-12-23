import { BrowserOnlyFirstAdmissionRecoveryConsent, type ReadFirstAdmissionRecoveryContext } from "./browser-only-first-admission-recovery-consent.js";
import { BrowserOnlyNativeProviderConsent } from "./browser-only-native-provider-consent.js";
import {
  DeviceAdminDashboard, hasFormFields, readSlotForm, type AdminDependencies, type AdminStorage,
} from "./device-admin-dashboard.js";
import { validateCanonicalBrowserOnlyPublicKey } from "./browser-only-public-pin.js";
import { BrowserOnlySiteConsent, readBrowserOnlySiteCeiling, type BrowserOnlySiteCeiling } from "./browser-only-site-consent.js";
import {
  readBrowserOnlyInitialEnrollmentPolicy, readBrowserOnlyNativeEnrollmentPolicy, isCurrentBrowserOnlyInitialEnrollmentPolicy, type BrowserOnlyInitialEnrollmentPolicy, type EdgeControlPlaneEnv,
} from "./runtime.js";

export const BROWSER_ONLY_ENROLLMENT_PATH = "/setup/vm2";
export type BrowserOnlyEnrollmentRouteEnv = EdgeControlPlaneEnv & {
  MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED?: string;
  // Public canonical SPKI from the verified VM2 install, never a secret or a browser input.
  MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI?: string;
  // Separate, optional operator ceiling. It neither grants a site nor changes deployment.
  MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY?: string;
};

type RoutePolicy = Readonly<{
  policy: BrowserOnlyInitialEnrollmentPolicy;
  publicSpki: Uint8Array<ArrayBuffer>;
  slotApprovalEnabled: boolean;
  siteCeiling: BrowserOnlySiteCeiling | null;
}>;
export function readBrowserOnlyEnrollmentRoutePolicy(env: BrowserOnlyEnrollmentRouteEnv): RoutePolicy | null {
  if (env.MCP_EDGE_ENABLED !== "true" || env.MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED !== "true") return null;
  const native = readBrowserOnlyNativeEnrollmentPolicy(env);
  if (env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY) {
    try { if (JSON.parse(env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY)?.version===2&&!native) return null; }
    catch { return null; }
  }
  const policy = native ?? readBrowserOnlyInitialEnrollmentPolicy(env);
  const hex = env.MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI;
  if (!policy || typeof hex !== "string" || hex.length !== 88 || !/^[0-9a-f]{88}$/u.test(hex)) return null;
  const publicSpki = new Uint8Array(44);
  for (let i = 0; i < publicSpki.length; i++) publicSpki[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return { policy, publicSpki, slotApprovalEnabled: env.MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED === "true",
    siteCeiling: native ? null : readBrowserOnlySiteCeiling(env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY) };
}

const headers = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};
const empty = (status: number) => new Response(null, { status, headers });
const page = (body: string, status = 200) => new Response('<!doctype html><html lang="pt-BR"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar VM2</title>' +
  '<main><h1>Conectar VM2</h1>' + body + "</main></html>", {
  status, headers: { ...headers, "content-type": "text/html; charset=utf-8" },
});
const refresh = '<p><a href="' + BROWSER_ONLY_ENROLLMENT_PATH + '">Voltar à conexão</a></p>';
const password = '<label>Senha da conta <input name="owner_password" type="password" autocomplete="current-password" maxlength="2048" required></label>';
const form = (action: "login" | "begin_slot" | "approve_slot" | "begin_pin" | "confirm_pin" |
  "begin_sites" | "confirm_sites" | "begin_sites_revoke" | "confirm_sites_revoke" |
  "begin_native" | "confirm_native" | "begin_native_revoke" | "confirm_native_revoke" |
  "begin_recovery" | "confirm_recovery", body: string, label: string) =>
  '<form method="post" action="' + BROWSER_ONLY_ENROLLMENT_PATH + '"><input type="hidden" name="action" value="' +
  action + '">' + body + '<button type="submit">' + label + '</button></form>';
function redirect(location: string, cookie?: string): Response {
  const values = new Headers({ ...headers, location });
  if (cookie) values.set("set-cookie", cookie);
  return new Response(null, { status: 303, headers: values });
}

function reconciliation(action: "slot" | "pin" | "sites" | "native", operationId: string): Response {
  return redirect(BROWSER_ONLY_ENROLLMENT_PATH + "?" + new URLSearchParams({ action, operation_id: operationId }));
}

function textValue(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function choiceFields(shown: { operationId: string; confirmationDigest: string }): string {
  // Both values come from the existing owner decision controller, not request values.
  return '<input type="hidden" name="operation_id" value="' + shown.operationId +
    '"><input type="hidden" name="confirmation_digest" value="' + shown.confirmationDigest + '">';
}

async function publicFingerprint(bytes: Uint8Array<ArrayBuffer>): Promise<string | null> {
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return await validateCanonicalBrowserOnlyPublicKey(bytes, digest) ? digest : null;
}

/** The route exposes only the existing structural slot and initial pin decisions.
 * Neither a page render, valid session, commitment nor reconciliation attaches a host. */
export class BrowserOnlyEnrollmentRoute {
  private readonly owner: DeviceAdminDashboard;
  private readonly sites: BrowserOnlySiteConsent;
  private readonly native: BrowserOnlyNativeProviderConsent;
  private readonly recovery: BrowserOnlyFirstAdmissionRecoveryConsent | null;

  constructor(storage: AdminStorage, deps: Pick<AdminDependencies, "authenticate" | "credentialVersion" | "runBrowserOnlyAuthorityMutation">,
    private readonly readPolicy: () => RoutePolicy | null, readRecoveryContext?: ReadFirstAdmissionRecoveryContext) {
    this.owner = new DeviceAdminDashboard(storage, { ...deps, devices: async () => [] }, "vm2-connection");
    this.native = new BrowserOnlyNativeProviderConsent(storage,this.owner,()=>this.readPolicy()?.policy??null,
      commit=>{if(!deps.runBrowserOnlyAuthorityMutation)throw new Error("native_authority_mutation_unavailable");
        return deps.runBrowserOnlyAuthorityMutation(commit);});
    this.recovery = readRecoveryContext ? new BrowserOnlyFirstAdmissionRecoveryConsent(storage, this.owner,
      () => this.readPolicy()?.policy ?? null, readRecoveryContext,
      commit => { if (!deps.runBrowserOnlyAuthorityMutation) throw new Error("native_authority_mutation_unavailable");
        return deps.runBrowserOnlyAuthorityMutation(commit); }) : null;
    this.sites = new BrowserOnlySiteConsent(storage, this.owner, async () => {
      const current = this.readPolicy();
      if (!current?.siteCeiling) return null;
      const fingerprint = await publicFingerprint(current.publicSpki);
      return fingerprint ? { policy: current.policy, ceiling: current.siteCeiling, fingerprint } : null;
    }, commit => deps.runBrowserOnlyAuthorityMutation?.(commit) ?? commit());
  }

  async handle(request: Request): Promise<Response> {
    const route = this.readPolicy();
    const url = new URL(request.url);
    if (!route || url.origin !== route.policy.slot.origin || url.pathname !== BROWSER_ONLY_ENROLLMENT_PATH ||
        request.signal.aborted || request.headers.has("authorization")) return empty(404);
    const { policy, publicSpki, slotApprovalEnabled } = route;
    const { slot } = policy;
    try {
      if (request.method === "GET") {
        const session = await this.owner.hasBrowserOnlyConnectionSession(request, slot);
        if (url.search) {
          if (!session || !hasFormFields(url.searchParams, ["action", "operation_id"])) return empty(404);
          const operationId = url.searchParams.get("operation_id");
          const action = url.searchParams.get("action");
          if (action === "slot") {
            const state = await this.owner.readBrowserOnlySlotAuthorityDisposition(request, slot.origin, "approve", operationId);
            return state?.currentState === "approved" && state.currentRevision === slot.revision &&
              state.revision === slot.revision ? page("<p>Destino autorizado. Ainda falta vincular a chave pública.</p>" + refresh) : empty(404);
          }
          if (action === "sites") {
            const status = await this.sites.status(request, operationId);
            return status === "approved" ? page("<p>Autorização de navegação registrada. Nenhum site foi aberto.</p>" + refresh)
              : status === "revoked" ? page("<p>Autorização de navegação revogada.</p>" + refresh)
              : status === "unconfirmed" ? page("<p>A decisão ainda não foi confirmada. Não reenvie a confirmação.</p>", 503)
              : empty(404);
          }
          if (action === "native" && operationId && policy.nativeProvider) {
            const keyFingerprint = await publicFingerprint(publicSpki);
            if (!keyFingerprint) return empty(404);
            const observedAtMs = await this.native.readObservedApproval(request, operationId, keyFingerprint);
            if (observedAtMs === null) return empty(404);
            const current = this.readPolicy();
            if (!current?.policy.nativeProvider || !publicSpki.every((byte, i) => current.publicSpki[i] === byte)) {
              return empty(404);
            }
            return page("<p>Decisão registrada. Nenhum navegador foi ativado por esta autorização.</p>" +
              "<p>observedAtMs: <code>" + observedAtMs + "</code></p>" + refresh);
          }
          if (action === "pin") {
            const keyFingerprint = await publicFingerprint(publicSpki);
            if (!keyFingerprint) return empty(404);
            const state = await this.owner.readBrowserOnlyInitialEnrollmentDisposition(request, slot, operationId, { policy, keyFingerprint });
            if (!state || state.outcome === "stale") return empty(404);
            return state.outcome === "observed"
              ? page("<p>Vínculo registrado. Aguardando prova da VM2. O navegador ainda não foi ativado.</p>")
              : page("<p>O vínculo ainda não foi confirmado. Não envie a confirmação de novo.</p>", 503);
          }
          return empty(404);
        }
        const recovery = session && policy.nativeProvider ? await this.recovery?.describe(request) : null;
        const recoveryControl = recovery ? "<p>Cliente MCP esperado: <code>" + textValue(recovery.clientId) + "</code>.</p>" +
          (recovery.status === "approved-unreserved"
            ? "<p>Recuperação autorizada e sem reserva no momento da consulta. Válida até <code>" +
              new Date(recovery.expiresAtMs).toISOString() + "</code>.</p>"
            : recovery.status === "expired-unreserved"
              ? "<p>A autorização expirou sem reserva.</p>" +
                form("begin_recovery", "", "Conferir nova autorização de recuperação")
              : form("begin_recovery", "", "Conferir recuperação da primeira conexão VM2")) : "";
        return session ? page("<p>Autorize o destino auxiliar antes de vincular a chave pública.</p>" +
          (slotApprovalEnabled && isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) ? form("begin_slot", "", "Conferir destino") : "") +
          (isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) ? form("begin_pin", '<label>Impressão digital local (SHA-256) <input name="fingerprint" maxlength="64" required></label>',
            "Conferir chave da VM2") : "") + (policy.nativeProvider ?
              (isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) ? form("begin_native","","Conferir autorização do navegador") : "") +
              recoveryControl +
              form("begin_native_revoke","","Revogar autorização do navegador") : "") + (route.siteCeiling ?
              form("begin_sites", "", "Conferir autorização de sites") +
              form("begin_sites_revoke", "", "Revogar autorização de sites") : "")) : page(form("login", password, "Entrar"));
      }
      if (request.method !== "POST") return empty(405);
      if (url.search || request.headers.get("origin") !== slot.origin ||
          request.headers.get("sec-fetch-site") !== "same-origin" ||
          !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/iu.test(request.headers.get("content-type") ?? "")) return empty(403);
      const fields = await readSlotForm(request);
      if (typeof fields === "number") return empty(fields);
      const action = fields.get("action");
      const passwordInput = fields.get("owner_password");
      if (action === "login") {
        if (!hasFormFields(fields, ["action", "owner_password"])) return empty(400);
        const cookie = await this.owner.beginBrowserOnlyConnectionSession(request, slot, passwordInput);
        return cookie ? redirect(BROWSER_ONLY_ENROLLMENT_PATH, cookie) : empty(403);
      }
      if (!(await this.owner.hasBrowserOnlyConnectionSession(request, slot))) return empty(404);
      const operationId = fields.get("operation_id");
      const confirmationDigest = fields.get("confirmation_digest");
      if ((action === "begin_slot" || action === "approve_slot" || action === "begin_pin" || action === "confirm_pin") &&
          !isCurrentBrowserOnlyInitialEnrollmentPolicy(policy)) return empty(404);
      if (action === "begin_slot") {
        if (!slotApprovalEnabled) return empty(404);
        if (!hasFormFields(fields, ["action"])) return empty(400);
        const shown = await this.owner.beginBrowserOnlySlotAuthorityPreparation(request, slot);
        return shown ? page("<p>Autorizar somente a VM2 auxiliar para navegação (revisão " + shown.scope.revision +
          "). Não vincula uma chave, não autoriza sites e não ativa o navegador.</p>" +
          form("approve_slot", choiceFields(shown) + password, "Autorizar destino")) : empty(404);
      }
      if (action === "approve_slot") {
        if (!slotApprovalEnabled) return empty(404);
        if (!hasFormFields(fields, ["action", "operation_id", "confirmation_digest", "owner_password"]) || !operationId) return empty(400);
        const state = await this.owner.confirmBrowserOnlySlotAuthority(request, slot, operationId, confirmationDigest, passwordInput);
        return state === "denied" ? empty(403) : reconciliation("slot", operationId);
      }
      if (action === "begin_recovery") {
        if (!policy.nativeProvider || !this.recovery || !hasFormFields(fields, ["action"])) return empty(404);
        const shown = await this.recovery.begin(request);
        if (!shown) return empty(404);
        return page("<p>A primeira conexão da VM2 falhou antes de estabelecer uma sessão. A autorização original expirou e continua encerrada.</p>" +
          (shown.renewal ? "<p>A autorização de recuperação anterior expirou sem reserva. Confirme uma nova decisão para o mesmo destino.</p>" : "") +
          "<p>Autorizar <strong>uma única nova tentativa</strong>, válida por até 10 minutos, para a mesma conta, dispositivo e perfil, " +
          "com a versão verificada abaixo. Não renova a autorização anterior e não concede acesso ao PC, terminal ou arquivos.</p>" +
          "<p>Cliente: <code>" + textValue(shown.facts.binding.mcpClientId) + "</code>; perfil: <code>" +
          textValue(shown.facts.binding.profileId) + "</code>.</p><p>Operação anterior: <code>" +
          textValue(shown.facts.oldOperationId) + "</code>; geração: " + shown.facts.priorGeneration +
          "; versão: <code>" + textValue(shown.facts.binding.sourceCommit) + "</code>.</p><p>SHA-256 do pacote: <code>" +
          textValue(shown.facts.binding.archiveSha256) + "</code>.</p><p>Chave pública do assinador (SHA-256): <code>" +
          textValue(shown.facts.issuerSpkiSha256) + "</code>.</p>" +
          form("confirm_recovery", choiceFields(shown) + password, "Autorizar recuperação única da VM2"));
      }
      if (action === "confirm_recovery") {
        if (!policy.nativeProvider || !this.recovery || !operationId ||
          !hasFormFields(fields, ["action","operation_id","confirmation_digest","owner_password"])) return empty(400);
        const state = await this.recovery.confirm(request, operationId, confirmationDigest, passwordInput);
        return state === "recorded" ? page("<p>Recuperação única autorizada. A conexão ainda depende das verificações do serviço; nenhuma sessão foi criada por esta página.</p>" + refresh)
          : state === "unconfirmed" ? page("<p>Decisão ainda não confirmada. Não reenvie.</p>",503) : empty(403);
      }
      if (action === "begin_native" || action === "begin_native_revoke") {
        if (!policy.nativeProvider || !hasFormFields(fields, ["action"])) return empty(404);
        const revoke=action==="begin_native_revoke";
        const shown=await this.native.begin(request,revoke?"revoke":"approve");
        if (!shown) return empty(404);
        return page((revoke?"<p>Revogar o navegador VM2 para o cliente autorizado.":"<p>Vincular o navegador nativo VM2 somente à conta, ao cliente e ao perfil confirmados. Permite usar as mesmas operações nativas de navegação pública sem cadastrar sites individualmente. Não autoriza acesso ao PC, arquivos, terminal ou outros recursos. O vínculo pode ser revogado.")+
          "</p><p>Cliente: <code>"+textValue(shown.facts.clientId)+"</code>; perfil: <code>"+textValue(shown.facts.profileId)+"</code>.</p>"+
          form(revoke?"confirm_native_revoke":"confirm_native",choiceFields(shown)+password,revoke?"Revogar navegador VM2":"Autorizar navegador VM2"));
      }
      if (action === "confirm_native" || action === "confirm_native_revoke") {
        if (!policy.nativeProvider || !hasFormFields(fields,["action","operation_id","confirmation_digest","owner_password"])||!operationId) return empty(400);
        const state=await this.native.confirm(request,action==="confirm_native"?"approve":"revoke",operationId,confirmationDigest,passwordInput);
        if (state === "recorded") return action === "confirm_native" ? reconciliation("native", operationId)
          : page("<p>Decisão registrada. Nenhum navegador foi ativado.</p>" + refresh);
        return state==="unconfirmed"?page("<p>Decisão ainda não confirmada. Não reenvie.</p>",503):empty(403);
      }
      if (action === "begin_sites" || action === "begin_sites_revoke") {
        if (!route.siteCeiling) return empty(404);
        if (!hasFormFields(fields, ["action"])) return empty(400);
        const revoke = action === "begin_sites_revoke";
        const shown = await this.sites.begin(request, revoke ? "revoke" : "approve");
        if (!shown) return empty(404);
        const destinations = shown.ceiling.sites.map(site => "<li><code>" + textValue(site.siteId) +
          "</code> " + textValue(site.origin) + (!revoke && site.mcpRead ?
            " (listar somente a aba autorizada e enviar uma imagem da aba ao chat, a pedido do proprietário)" : "") +
          (!revoke && site.mcpClose ? " (fechar a própria aba da VM2 pelo chat; a última aba encerra essa tentativa)" : "") +
          "</li>").join("");
        const limits = shown.ceiling.sites.some(site => site.mcpRead)
          ? "não abre uma aba nem autoriza controle ou acesso ao visualizador. Somente os sites marcados permitem leitura no chat."
          : "não abre uma aba e não autoriza imagem ou controle.";
        return page((revoke ? "<p>Revogar a autorização do cliente MCP nesses sites da VM2, mesmo desconectada.</p>" :
          "<p>Permitir ao cliente MCP registrado <code>" + textValue(shown.ceiling.clientId) +
          "</code> abrir somente os seguintes sites na VM2 auxiliar. Esta ação não liga o dispositivo, " +
          limits + "</p><ul>" + destinations + "</ul>") +
          form(revoke ? "confirm_sites_revoke" : "confirm_sites", choiceFields(shown) + password,
            revoke ? "Confirmar revogação" : "Autorizar estes sites"));
      }
      if (action === "confirm_sites" || action === "confirm_sites_revoke") {
        if (!route.siteCeiling) return empty(404);
        if (!hasFormFields(fields, ["action", "operation_id", "confirmation_digest", "owner_password"]) || !operationId) return empty(400);
        const state = await this.sites.confirm(request, action === "confirm_sites" ? "approve" : "revoke", operationId,
          confirmationDigest, passwordInput);
        return state === "denied" ? empty(403) : reconciliation("sites", operationId);
      }
      if (action === "begin_pin") {
        if (!hasFormFields(fields, ["action", "fingerprint"])) return empty(400);
        const expected = await publicFingerprint(publicSpki);
        if (!expected || fields.get("fingerprint") !== expected) return empty(400);
        const ingress = policy.deploymentIngress;
        if (ingress && (!ingress.stillConfigured() || ingress.keyFingerprint !== expected)) return empty(404);
        const shown = await this.owner.beginBrowserOnlyInitialEnrollment(request, policy, publicSpki, expected);
        return shown ? page("<p>Vincular a chave pública da VM2 auxiliar (revisão " + shown.scope.slotRevision +
          "): <code>" + expected + "</code></p><p>Confirme somente se coincide com a impressão digital local.</p>" +
          form("confirm_pin", choiceFields(shown) + password, "Vincular chave pública")) : empty(404);
      }
      if (action === "confirm_pin") {
        if (!hasFormFields(fields, ["action", "operation_id", "confirmation_digest", "owner_password"]) || !operationId) return empty(400);
        const expected = await publicFingerprint(publicSpki);
        if (!expected) return empty(404);
        const ingress = policy.deploymentIngress;
        if (ingress && (!ingress.stillConfigured() || ingress.keyFingerprint !== expected)) return empty(404);
        if (ingress && operationId !== ingress.enrollmentOperationId) return empty(403);
        const state = await this.owner.confirmBrowserOnlyInitialEnrollment(request, policy, operationId, confirmationDigest,
          passwordInput, expected);
        return state === "denied" ? empty(403) : reconciliation("pin", operationId);
      }
      return empty(400);
    } catch { return empty(404); }
  }
}

