import { readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyConnectorLane } from "./browser-only-connector.js";
import { BrowserOnlyDesktopControl, createBrowserOnlyDesktopOwnerPorts,
  type DesktopControlSnapshot } from "./browser-only-desktop-control.js";
import { BROWSER_ONLY_DESKTOP_SETUP_PATH, handleBrowserOnlyDesktopSetup, handleBrowserOnlyDesktopSocket,
  serveBrowserOnlyDesktopSocket, type BrowserOnlyDesktopRoutePorts, type BrowserOnlyDesktopScope } from
  "./browser-only-desktop-route.js";
import { acceptsBrowserOnlyDesktopSetup, renderBrowserOnlyDesktopSetupPage } from "./browser-only-desktop-setup-page.js";
import { browserOnlyViewerPath } from "./browser-only-viewer-sessions.js";
import { hasFormFields, readSlotForm, type AdminStorage, type DeviceAdminDashboard } from "./device-admin-dashboard.js";

type Store = AdminStorage & { transaction<T>(work: (tx: AdminStorage) => Promise<T>): Promise<T> };
type LegacyTarget = NonNullable<Awaited<ReturnType<BrowserOnlyConnectorLane["readBrowserOnlyDesktopTarget"]>>>;
type DesktopLane = Pick<BrowserOnlyConnectorLane, "runAuthorityMutation" |
  "sendAuthorizedBrowserOnlyDesktopInput" | "commitBrowserOnlyViewerSelectionAfterDesktopProof"> & Readonly<{
    readBrowserOnlyDesktopTarget(tx: Pick<AccountStorage, "get">, scope?: BrowserOnlyDesktopScope):
      Promise<(LegacyTarget & Readonly<{ nativeProvider?: true }>) | null>;
    /** Native peer must ACK that the exact member has the exclusive whole
     * control fence, before any input is relayed. Not a Viewer grant. */
    beginAuthorizedNativeDesktopControl?(scope: DesktopControlSnapshot, desktopId: string,
      signal: AbortSignal, expiresAtMs: number): Promise<boolean> | null;
    retireAuthorizedNativeDesktopControl?(desktopId: string): void;
  }>;
type Ports = Readonly<{
  origin: string;
  enabled(): boolean;
  store: Store;
  lane: DesktopLane;
  setup: Pick<DeviceAdminDashboard, "readBrowserOnlyConnectionOwner" | "beginBrowserOnlyConnectionSession">;
  readProtectedSetupSlot(): Parameters<DeviceAdminDashboard["readBrowserOnlyConnectionOwner"]>[2] | null;
  readWatchEligibility(tx: Pick<AccountStorage, "get">, request: Request, scope: BrowserOnlyDesktopScope): Promise<boolean>;
}>;

/** Exactly one controller instance per owner DO. Create only from protected
 * deployment opt-in and the existing authenticated setup and watch surfaces.
 * It never accepts a general input target, route, bind key or auth fallback. */
export function createBrowserOnlyDesktopComposition(ports: Ports) {
  type Control = Parameters<BrowserOnlyDesktopRoutePorts["register"]>[3];
  const sockets = new WeakMap<object, Readonly<{ scope: BrowserOnlyDesktopScope; request: Request; control: Control }>>();
  // Separate from the watch cookie and per-input abort: exact PoP connection.
  const nativeControls = new WeakMap<object, Readonly<{ desktopId: string; end: AbortController }>>();
  const { origin, store, lane } = ports;
  const enabled = () => ports.enabled() === true;
  const setupSlot = () => {
    const slot = enabled() && ports.readProtectedSetupSlot();
    return slot && slot.origin === origin ? slot : null;
  };
  const binding = async (tx: AdminStorage, selection?: BrowserOnlyDesktopScope) => {
    if (!enabled()) return null;
    const target = await lane.readBrowserOnlyDesktopTarget(tx, selection);
    if (!target || target.slot.origin !== origin || !enabled()) return null;
    const { receipt, slot } = target;
    const anchor = Object.freeze({
      origin, ownerUserId: receipt.ownerUserId, clientId: target.clientId,
      registrationId: receipt.registrationId, runtimeId: receipt.runtimeId, slotRevision: receipt.slotRevision,
      serverKeyFingerprint: target.keyFingerprint, sitePolicyRevision: receipt.policyRevision,
      expiresAtMs: target.authorityExpiresAtMs,
      ...(target.nativeProvider === true ? { nativeProvider: true as const } : {}),
    });
    return { anchor, receipt, slot };
  };
  const readControlScope = async (tx: AdminStorage, socket: object): Promise<DesktopControlSnapshot | null> => {
    const selected = sockets.get(socket);
    if (!selected || !enabled() || !await ports.readWatchEligibility(tx, selected.request, selected.scope)) return null;
    const target = await binding(tx, selected.scope);
    const credentialVersion = target && await readPinnedOwnerCredentialVersion(tx, target.anchor.ownerUserId);
    if (!target?.receipt.originSha256 || !credentialVersion || sockets.get(socket) !== selected || !enabled()) return null;
    const { receipt } = target;
    const { operationId, attemptId, browserEpoch, connectionGeneration, sessionId, taskId, tabId,
      selectionRevision, siteId, originSha256, leaseExpiresAtMs } = receipt;
    if (!originSha256) return null;
    return Object.freeze({ ...target.anchor, credentialVersion, operationId, attemptId, browserEpoch, connectionGeneration,
      sessionId, taskId, tabId, selectionRevision, siteId, originSha256, leaseExpiresAtMs });
  };
  const authority = new BrowserOnlyDesktopControl({
    origin, enabled, transact: work => store.transaction(work),
    runSerialized: work => lane.runAuthorityMutation(work),
    ...createBrowserOnlyDesktopOwnerPorts(ports.setup, tx => binding(tx), setupSlot),
    readCurrentControlScope: readControlScope,
    selectViewerAfterProof: scope => lane.commitBrowserOnlyViewerSelectionAfterDesktopProof(scope),
    openNativeControl(socket, scope, expiresAtMs) {
      const selected = sockets.get(socket);
      if (scope.nativeProvider !== true || !selected || selected.control.lifetime.aborted || nativeControls.has(socket) ||
          !enabled() || !lane.beginAuthorizedNativeDesktopControl || !lane.retireAuthorizedNativeDesktopControl) return null;
      const end = new AbortController();
      const control = Object.freeze({ desktopId: selected.control.desktopId, end });
      nativeControls.set(socket, control);
      const signal = AbortSignal.any([selected.control.lifetime, end.signal]);
      const ack = lane.beginAuthorizedNativeDesktopControl(scope, control.desktopId, signal, expiresAtMs);
      return ack && ack.then(ok => ok === true && !signal.aborted && nativeControls.get(socket) === control);
    },
    retireNativeControl(socket, reason) {
      const control = nativeControls.get(socket);
      if (!control) return;
      nativeControls.delete(socket);
      control.end.abort();
      try { lane.retireAuthorizedNativeDesktopControl?.(control.desktopId); }
      finally { sockets.get(socket)?.control.retire(reason); }
    },
    async readInputAdmission(tx, snapshot, socket) {
      // Additional exact-slot/site/tab/owner re-read, not inferred from a
      // watch page or phase. The receiving trusted Child must independently
      // check its live DOM/credential phase and Page before every side effect.
      const current = await readControlScope(tx, socket);
      return current !== null && JSON.stringify(current) === JSON.stringify(snapshot);
    },
  });
  const route: BrowserOnlyDesktopRoutePorts = {
    enabled, origin, authority,
    canWatch: (request, scope) => store.transaction(tx => ports.readWatchEligibility(tx, request, scope)),
    register(socket, scope, request, control) {
      if (sockets.has(socket) || !enabled()) return null;
      // Retain only the original authenticated watch selection for repeated
      // transaction checks. The HTTP upgrade request's signal is not a grant;
      // socket disposal independently destroys the association.
      const retained = new Headers();
      for (const field of ["cookie", "origin", "upgrade", "sec-fetch-site"] as const) {
        const value = request.headers.get(field);
        if (value !== null) retained.set(field, value);
      }
      const selected = Object.freeze({
        scope: Object.freeze({ ...scope }), control,
        request: new Request(origin + browserOnlyViewerPath(scope) + "/desktop", { headers: retained }),
      });
      sockets.set(socket, selected);
      return () => { if (sockets.get(socket) === selected) sockets.delete(socket); };
    },
    forward: (command, signal, ticket) => lane.sendAuthorizedBrowserOnlyDesktopInput(command, signal, ticket),
  };
  const unavailable = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  return Object.freeze({
    origin, enabled,
    async setup(request: Request): Promise<Response> {
      if (!acceptsBrowserOnlyDesktopSetup(request, enabled() ? origin : null)) return unavailable();
      try {
        if (request.method === "GET") {
          const ownerSignedIn = await store.transaction(async tx => {
            const slot = setupSlot();
            return !!slot && !!await ports.setup.readBrowserOnlyConnectionOwner(tx, request, slot);
          });
          return enabled() && !request.signal.aborted ? renderBrowserOnlyDesktopSetupPage(ownerSignedIn) : unavailable();
        }
        const media = request.headers.get("content-type");
        if (media === "application/json") return handleBrowserOnlyDesktopSetup(request, route);
        const [formMedia, ...params] = (media ?? "").split(";").map(field => field.trim().toLowerCase());
        if (formMedia !== "application/x-www-form-urlencoded" ||
            params.length > 1 || params.length === 1 && params[0] !== "charset=utf-8") return unavailable();
        const fields = await readSlotForm(request);
        if (typeof fields === "number" || !hasFormFields(fields, ["action", "owner_password"]) ||
            fields.get("action") !== "login") return unavailable();
        const slot = setupSlot();
        if (!slot || request.signal.aborted) return unavailable();
        const cookie = await ports.setup.beginBrowserOnlyConnectionSession(request, slot, fields.get("owner_password"));
        return cookie && enabled() && !request.signal.aborted ? new Response(null, { status: 303, headers: {
          "cache-control": "no-store", location: BROWSER_ONLY_DESKTOP_SETUP_PATH, "set-cookie": cookie,
        } }) : unavailable();
      } catch { return unavailable(); }
    },
    socket(request: Request, scope: BrowserOnlyDesktopScope) {
      return handleBrowserOnlyDesktopSocket(request, browserOnlyViewerPath(scope), scope, route);
    },
    // Internal server socket adapter (the account route owns the client
    // upgrade). The synthetic boundary test also exercises this exact path.
    serve(request: Request, scope: BrowserOnlyDesktopScope,
      socket: Parameters<typeof serveBrowserOnlyDesktopSocket>[3]) {
      return serveBrowserOnlyDesktopSocket(request, browserOnlyViewerPath(scope), scope, socket, route);
    },
  });
}
