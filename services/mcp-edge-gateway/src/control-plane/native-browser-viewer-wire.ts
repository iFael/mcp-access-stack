import { matchBrowserOnlyDesktopBinding, parseBrowserOnlyDesktopBinding, type BrowserOnlyDesktopInputBinding,
  type BrowserOnlyDesktopWireRequest } from "../../../../packages/mcp-core/src/browser-only-desktop-input.js";
import { readBrowserOnlyFrameWire, encodeBrowserOnlyFrameWire, decodeBrowserOnlyJpeg,
  MAX_BROWSER_ONLY_FRAME_WIRE_BYTES } from "../../../../packages/mcp-core/src/browser-only-frame-wire.js";
import { hashBrowserOnlySiteOrigin } from "../../../../packages/mcp-core/src/browser-only-site-open.js";
import { browserVm2TabRef } from "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { projectBrowserOnlyPassiveTabsBinding } from "../../../../packages/mcp-core/src/browser-only-tabs-ipc.js";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyConnectorLane, BrowserOnlyOpenReceipt } from "./browser-only-connector.js";
import type { DesktopControlSnapshot } from "./browser-only-desktop-control.js";
import type { BrowserOnlyDesktopScope } from "./browser-only-desktop-route.js";
import type { NativeBrowserMemberAuthority, NativeMemberObservationRow, NativeMemberPeer } from "./native-browser-member-authority.js";
import type { NativeBrowserViewerEdgePorts, NativeViewerObservedMember } from "./native-browser-viewer-edge.js";
import { createBrowserOnlyViewerPhase } from "./browser-only-viewer-phase.js";
import { createBrowserOnlyDesktopEdgeSender } from "./browser-only-desktop-edge-sender.js";
import { isBrowserOnlyPhaseWireMessage } from "../../../../packages/mcp-core/src/browser-only-phase-ipc.js";
import { readBrowserOnlyNativeEnrollmentPolicy, type EdgeControlPlaneEnv } from "./runtime.js";

type Tx = Pick<AccountStorage, "get">;
type Store = NativeBrowserViewerEdgePorts["storage"];
type ViewerReceipt = BrowserOnlyDesktopInputBinding & Readonly<{ viewerProfileId: string; keyFingerprint: string; memberRevision: number }>;
type ViewerEnv = EdgeControlPlaneEnv & { MCP_BROWSER_ONLY_WATCH_ENABLED?: string; MCP_BROWSER_ONLY_WATCH_PROFILE_ID?: string };
type Observation = Readonly<{ socket: WebSocket; requestId: string; receipt: ViewerReceipt }>;
type Selected = Readonly<{ socket: WebSocket; alias: string; owner: string; observation: Observation }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const HEX = /^[a-f0-9]{64}$/u;
const PROFILE = /^[A-Za-z0-9_-]{1,128}$/u;
const exact = (v: unknown, fields: readonly string[]): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === fields.length &&
  fields.every(k => Object.hasOwn(v,k));
const sameScope = (r: ViewerReceipt, s?: BrowserOnlyDesktopScope): boolean =>
  !s || r.runtimeId === s.runtimeId && r.browserEpoch === s.browserEpoch && r.taskId === s.taskId &&
  (s.tabId === r.tabId || s.tabId === browserVm2TabRef(r.tabId));

/** Native selection is explicit even if policy is currently invalid. A broken
 * native provision cannot silently make the configured-site viewer an allowed provider. */
export function selectsNativeBrowserViewer(env: EdgeControlPlaneEnv): boolean {
  const e = env as EdgeControlPlaneEnv & { MCP_VM2_HOST_LAUNCH_POLICY?: string };
  for (const candidate of [env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY, e.MCP_VM2_HOST_LAUNCH_POLICY]) {
    if (!candidate || candidate.length > 8192) continue;
    try { if (JSON.parse(candidate)?.version === 2) return true; } catch { /* Other exact lane controls still apply. */ }
  }
  return false;
}

function matchesPeer(r: ViewerReceipt, p: NativeMemberPeer | null): p is NativeMemberPeer {
  return !!p && r.ownerUserId === p.ownerUserId && r.registrationId === p.registrationId &&
    r.runtimeId === p.runtimeId && r.slotRevision === p.slotRevision && r.attemptId === p.attemptId &&
    r.browserEpoch === p.browserEpoch && r.connectionGeneration === p.connectionGeneration &&
    Date.now() < r.leaseExpiresAtMs && r.leaseExpiresAtMs <= p.leaseExpiresAtMs;
}

export function readNativeViewerObservation(frame: unknown, socket: WebSocket, peer: NativeMemberPeer | null): Observation | null {
  if (!peer || !exact(frame, ["type","requestId","leaseRevision","attemptId","browserEpoch","connectionGeneration","viewer"]) ||
      frame.type !== "native-viewer-observed" || typeof frame.requestId !== "string" || !UUID.test(frame.requestId) ||
      frame.leaseRevision !== peer.leaseRevision || frame.attemptId !== peer.attemptId ||
      frame.browserEpoch !== peer.browserEpoch || frame.connectionGeneration !== peer.connectionGeneration) return null;
  const r = frame.viewer;
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const { viewerProfileId, keyFingerprint, memberRevision, ...rawBinding } = r as Record<string, unknown>;
  const b = parseBrowserOnlyDesktopBinding(rawBinding);
  if (!b || b.tabId !== b.operationId || !UUID.test(b.tabId) || b.siteId !== "public-" + b.originSha256.slice(0,56) ||
      typeof viewerProfileId !== "string" || !PROFILE.test(viewerProfileId) ||
      typeof keyFingerprint !== "string" || !HEX.test(keyFingerprint) || typeof memberRevision !== "number" ||
      !Number.isSafeInteger(memberRevision) || memberRevision <= 0) return null;
  const receipt = Object.freeze({ ...b, viewerProfileId, keyFingerprint, memberRevision });
  return matchesPeer(receipt, peer) ? Object.freeze({ socket, requestId: frame.requestId, receipt }) : null;
}

export class NativeBrowserViewerWire {
  readonly ports: NativeBrowserViewerEdgePorts;
  readonly #desktopWire = createBrowserOnlyDesktopEdgeSender();
  readonly #members = new Map<string, Selected>();
  readonly #refresh = new Map<string, Observation>();
  #selected: string | undefined;
  #phase: Readonly<{ target: Selected; life: AbortController;
    pipe: NonNullable<ReturnType<typeof createBrowserOnlyViewerPhase>> }> | undefined;
  #view: Readonly<{ target: Selected; grantId: string }> | undefined;
  #frame: Readonly<{ socket: WebSocket; grantId: string; requestId: string; stop(): void;
    resolve(result: Uint8Array<ArrayBuffer> | null): void }> | undefined;
  #control: { target: Selected; id: string; expiresAtMs: number; signal: AbortSignal;
    confirmed: boolean; finish(ok: boolean): void; cleanup(): void } | undefined;

  constructor(private readonly storage: Store, private readonly env: ViewerEnv,
    private readonly lane: () => BrowserOnlyConnectorLane | undefined,
    private readonly members: NativeBrowserMemberAuthority) {
    this.ports = {
      storage,
      runAuthorityMutation: work => this.lane()?.runAuthorityMutation(work) ?? Promise.reject(Error("native provider unavailable")),
      enabled: () => this.enabled(),
      desktopEnabled: () => this.enabled() && env.MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED === "true",
      readMember: (tx, scope) => this.readMember(tx, scope),
      readRetryMember: (tx,scope) => this.readRetryMember(tx,scope),
      isSelected: scope => {
        const target = this.#selectedTarget(scope);
        return !!target && this.#live(target);
      },
      selectAfterDesktopProof: snapshot => this.#selectAfterProof(snapshot),
      observePhase: (receipt, signal) => this.#observePhase(receipt, signal),
      capture: (grant, requestId, signal) => this.#capture(grant, requestId, signal),
      cancelCapture: id => this.#cancelView(id),
      openDesktop: (snapshot, id, signal, expiry) => this.#openDesktop(snapshot, id, signal, expiry),
      retireDesktop: id => this.#retireDesktop(id),
      sendDesktop: (command, signal, current) => this.#sendDesktop(command, signal, current),
    };
  }
  enabled(): boolean {
    const policy = readBrowserOnlyNativeEnrollmentPolicy(this.env);
    return this.env.MCP_BROWSER_ONLY_WATCH_ENABLED === "true" && !!policy?.nativeProvider?.stillConfigured() &&
      policy.nativeProvider.profileId === this.env.MCP_BROWSER_ONLY_WATCH_PROFILE_ID;
  }
  peer(socket: WebSocket): NativeMemberPeer | null { return this.lane()?.nativeMemberPeer(socket) ?? null; }

  /** Call only after exact MCP pending observation, successful browser result,
   * and atomic alias + current independently verified member consumption. */
  async installOpened(observation: Observation, owner: string, alias: string, select: boolean): Promise<boolean> {
    const target = { socket: observation.socket, alias, owner, observation };
    const installed = await this.storage.transaction(tx => this.#validated(tx, target));
    if (!installed || !this.#live(target, false)) return false;
    const id = observation.receipt.operationId;
    for (const [activeId, current] of this.#members) {
      if (!this.#live(current, false) || current.owner === owner && current.alias === alias && activeId !== id) {
        this.#members.delete(activeId); this.#refresh.delete(activeId);
      }
    }
    if (this.#members.size >= 20 && !this.#members.has(id)) return false;
    const predecessor = this.#members.get(id);
    if (predecessor && (predecessor.owner !== owner || predecessor.alias !== alias || predecessor.socket !== observation.socket ||
        predecessor.observation.receipt.sessionId !== observation.receipt.sessionId ||
        predecessor.observation.receipt.selectionRevision > observation.receipt.selectionRevision)) return false;
    this.#members.set(id, target);
    if (select || this.#selected === id) this.#setSelection(id, !!predecessor && predecessor !== target);
    return true;
  }
  async observeRefresh(o: Observation): Promise<void> {
    const id = o.receipt.operationId, old = this.#members.get(id);
    if (!old || old.socket !== o.socket || old.observation.receipt.sessionId !== o.receipt.sessionId ||
        o.receipt.selectionRevision <= old.observation.receipt.selectionRevision) return;
    this.#refresh.set(id, o); // Inert until exact same member authorizationId has been committed.
    const next = { ...old, observation:o };
    const valid = await this.storage.transaction(tx => this.#validated(tx, next, o.requestId));
    if (!valid || this.#members.get(id) !== old || this.#refresh.get(id) !== o) return;
    this.#members.set(id, next);
    this.#refresh.delete(id);
    if (this.#selected === id) this.#setSelection(id, true);
  }
  async readForOpen(socket: WebSocket, owner: string, alias: string): Promise<BrowserOnlyOpenReceipt | null> {
    const target = [...this.#members.values()].find(v => v.socket === socket && v.owner === owner && v.alias === alias);
    if (!target) return null;
    return (await this.storage.transaction(tx => this.#validated(tx, target)))?.receipt ?? null;
  }
  forgetClosed(socket: WebSocket, owner: string, aliases: readonly string[]): void {
    for (const [id,t] of this.#members) {
      if (t.socket !== socket || t.owner !== owner || !aliases.includes(t.alias)) continue;
      this.#members.delete(id); this.#refresh.delete(id);
      if (this.#selected === id) {
        this.#selected = undefined;
        this.#phase?.life.abort(); this.#phase = undefined;
        if (this.#view) this.#cancelView(this.#view.grantId);
        if (this.#control) this.#retireDesktop(this.#control.id);
      }
    }
  }
  forget(socket: WebSocket): void {
    for (const [id, t] of this.#members) if (t.socket === socket) { this.#members.delete(id); this.#refresh.delete(id); }
    if (this.#phase?.target.socket === socket) { this.#phase.life.abort(); this.#phase = undefined; }
    if (this.#view?.target.socket === socket) this.#cancelView(this.#view.grantId);
    if (this.#frame?.socket === socket) this.#frame.stop();
    if (this.#control?.target.socket === socket) this.#retireDesktop(this.#control.id);
    this.#desktopWire.retire(socket);
  }

  receive(socket: WebSocket, message: string): boolean {
    const peer = this.peer(socket);
    if (!peer) return false;
    if (this.#desktopWire.receive(socket, message)) return true;
    if (isBrowserOnlyPhaseWireMessage(message)) {
      if (this.#phase?.target.socket === socket && this.#live(this.#phase.target)) this.#phase.pipe.receive(message);
      return true;
    }
    if (message.startsWith('{"type":"native-desktop-control-open-result",') && message.length <= 256) {
      try {
        const r:unknown = JSON.parse(message), c = this.#control;
        if (c?.target.socket === socket && exact(r, ["type","desktopId","approved"]) &&
            r.type === "native-desktop-control-open-result" && r.desktopId === c.id && typeof r.approved === "boolean" &&
            JSON.stringify(r) === message) c.finish(r.approved && this.#live(c.target) && !c.signal.aborted);
      } catch { /* No admission on noncanonical input. */ }
      return true;
    }
    if (!message.startsWith('{"type":"reply",') && !message.startsWith('{"type":"ended",')) return false;
    const pending = this.#frame;
    if (!pending || pending.socket !== socket || message.length > MAX_BROWSER_ONLY_FRAME_WIRE_BYTES) return true;
    const r = readBrowserOnlyFrameWire(message);
    if (!r || (r.type !== "reply" && r.type !== "ended") || r.grantId !== pending.grantId) return true;
    if (r.type === "ended") this.#cancelView(r.grantId, false);
    else if (r.type === "reply" && r.requestId === pending.requestId) pending.resolve(decodeBrowserOnlyJpeg(r.jpeg));
    return true;
  }

  async readMember(tx: Tx, scope?: BrowserOnlyDesktopScope): Promise<NativeViewerObservedMember | null> {
    const prior = scope ? [...this.#members.values()].find(v => sameScope(v.observation.receipt, scope))
      : this.#members.size === 1 ? this.#members.values().next().value as Selected | undefined : undefined;
    if (!prior) return null;
    // This is a durable-object transaction read; never publish a selection or
    // mutate the physical peer in a retryable storage callback.
    return this.#validated(tx, prior);
  }

  /** Pending native renewal carries an authorized retry hint, never an
   * observation/phase, JPEG or desktop authority. A post-ACK observation gap
   * is recognized only by the committed next exact standing member revision. */
  async readRetryMember(tx: Tx, scope: BrowserOnlyDesktopScope) {
    const t=this.#selectedTarget(scope), r=t?.observation.receipt, policy=readBrowserOnlyNativeEnrollmentPolicy(this.env);
    if(!t || !r || scope.tabId!==browserVm2TabRef(r.operationId) || !this.#live(t) || !policy?.nativeProvider ||
        !policy.deploymentIngress || r.keyFingerprint!==policy.deploymentIngress.keyFingerprint ||
        r.viewerProfileId!==policy.nativeProvider.profileId || r.policyRevision!==policy.nativeProvider.revision) return null;
    const pending=await this.members.readPendingRenewal(tx,t.socket,t.owner,t.alias);
    const m=pending ?? await this.members.readObserved(tx,t.socket,t.owner,t.alias);
    if(!m || m.clientId!==policy.nativeProvider.clientId || m.ownerUserId!==r.ownerUserId ||
        m.runtimeId!==r.runtimeId || m.registrationId!==r.registrationId || m.slotRevision!==r.slotRevision ||
        m.attemptId!==r.attemptId || m.browserEpoch!==r.browserEpoch || m.connectionGeneration!==r.connectionGeneration ||
        m.member.taskId!==r.taskId || m.member.grantId!==r.tabId ||
        r.originSha256!==await hashBrowserOnlySiteOrigin(m.member.origin) || this.#selectedTarget(scope)!==t ||
        !this.#live(t) || !policy.nativeProvider.stillConfigured() || !policy.deploymentIngress.stillConfigured()) return null;
    if(pending ? !sameMember(pending,r) :
        (!m.authorizationId || !UUID.test(m.authorizationId) || m.member.memberRevision!==r.memberRevision+1 ||
          m.member.expiresAtMs<=r.leaseExpiresAtMs)) return null;
    return Object.freeze({watch:Object.freeze({ownerUserId:r.ownerUserId,registrationId:r.registrationId,
      runtimeId:r.runtimeId,browserEpoch:r.browserEpoch,taskId:r.taskId,tabId:scope.tabId,slotRevision:r.slotRevision,
      policyRevision:r.policyRevision,keyFingerprint:r.keyFingerprint,viewerProfileId:r.viewerProfileId}),
      retryAfterMs:pending?.retryAfterMs??750});
  }

  async #validated(tx: Tx, t: Selected, authorizationId?: string): Promise<NativeViewerObservedMember | null> {
    const r = t.observation.receipt, n = readBrowserOnlyNativeEnrollmentPolicy(this.env), peer = this.peer(t.socket);
    if (!this.enabled() || !n?.nativeProvider || !n.deploymentIngress || !matchesPeer(r, peer) ||
        r.ownerUserId !== t.owner || r.keyFingerprint !== n.deploymentIngress.keyFingerprint ||
        r.viewerProfileId !== n.nativeProvider.profileId || r.policyRevision !== n.nativeProvider.revision) return null;
    const m = await this.members.readObserved(tx, t.socket, t.owner, t.alias);
    if (!m || m.clientId !== n.nativeProvider.clientId || !sameMember(m, r) ||
        (authorizationId !== undefined && m.authorizationId !== authorizationId) ||
        r.originSha256 !== await hashBrowserOnlySiteOrigin(m.member.origin) || !this.#live(t, false) ||
        !n.nativeProvider.stillConfigured() || !n.deploymentIngress.stillConfigured()) return null;
    const { viewerProfileId, keyFingerprint, memberRevision: _revision, ...binding } = r;
    const receipt: BrowserOnlyOpenReceipt = Object.freeze({ ...binding, expiresAtMs: binding.leaseExpiresAtMs });
    return Object.freeze({ receipt, keyFingerprint, viewerProfileId, slot: n.slot, clientId: m.clientId,
      authorityExpiresAtMs: m.authorityExpiresAtMs, memberRevision: m.member.memberRevision,
      current: () => this.#live(t) });
  }
  #live(target: Selected, requireRegistered = true): boolean {
    const r = target.observation.receipt;
    return this.enabled() && matchesPeer(r, this.peer(target.socket)) &&
      (!requireRegistered || this.#members.get(r.operationId) === target);
  }
  #selectedTarget(scope?: BrowserOnlyDesktopScope): Selected | null {
    const t = this.#selected ? this.#members.get(this.#selected) : undefined;
    return t && sameScope(t.observation.receipt, scope) ? t : null;
  }
  #setSelection(id: string, renewed = false): void {
    if (this.#selected !== id || renewed) {
      this.#phase?.life.abort(); this.#phase = undefined;
      if (this.#view) this.#cancelView(this.#view.grantId);
      this.#frame?.stop();
      if (this.#control) this.#retireDesktop(this.#control.id);
    }
    this.#selected = id;
  }
  #selectAfterProof(s: DesktopControlSnapshot): boolean {
    const t = this.#members.get(s.operationId), r = t?.observation.receipt;
    if (!t || !r || !this.#live(t) || s.nativeProvider !== true || s.serverKeyFingerprint !== r.keyFingerprint ||
        s.expiresAtMs <= Date.now() || !matchBrowserOnlyDesktopBinding({ ...s, policyRevision: s.sitePolicyRevision }, r)) return false;
    this.#setSelection(s.operationId); return true;
  }
  #observePhase(receipt: BrowserOnlyOpenReceipt, signal: AbortSignal) {
    const t = this.#selectedTarget(receipt);
    if (!t || !this.#live(t) || signal.aborted || t.observation.receipt.selectionRevision !== receipt.selectionRevision) return null;
    const live = () => this.#selectedTarget(receipt) === t && this.#live(t);
    if (this.#phase?.life.signal.aborted) this.#phase = undefined;
    const cached = this.#phase;
    if (cached && cached.target !== t) return null;
    if (cached) return cached.pipe.observe({ binding: projectBrowserOnlyPassiveTabsBinding(receipt),
      tabId: receipt.tabId, selectionRevision: receipt.selectionRevision }, signal);
    const life = new AbortController();
    const pipe = createBrowserOnlyViewerPhase(live, msg => {
      if (!live() || life.signal.aborted) return false;
      try { t.socket.send(msg); return true; } catch { life.abort(); return false; }
    }, life.signal);
    if (!pipe) return null;
    this.#phase = { target: t, life, pipe };
    return pipe.observe({ binding: projectBrowserOnlyPassiveTabsBinding(receipt),
      tabId: receipt.tabId, selectionRevision: receipt.selectionRevision }, signal);
  }

  #capture(grant: Parameters<NativeBrowserViewerEdgePorts["capture"]>[0], requestId: string, signal: AbortSignal):
    ReturnType<NativeBrowserViewerEdgePorts["capture"]> {
    const t = this.#selectedTarget(grant), r = t?.observation.receipt;
    if (!t || !r || this.#frame || signal.aborted || !this.#live(t) ||
        grant.tabId !== r.tabId || grant.ownerUserId !== r.ownerUserId || grant.registrationId !== r.registrationId ||
        grant.slotId !== "auxiliary" || grant.slotRevision !== r.slotRevision || grant.attemptId !== r.attemptId ||
        grant.connectionGeneration !== r.connectionGeneration || grant.selectionRevision !== r.selectionRevision ||
        grant.leaseExpiresAtMs !== r.leaseExpiresAtMs || grant.expiresAtMs > r.leaseExpiresAtMs ||
        this.#view && (this.#view.target !== t || this.#view.grantId !== grant.grantId)) return null;
    this.#view ??= { target: t, grantId: grant.grantId };
    return new Promise(resolve => {
      const cleanup = (value: Uint8Array<ArrayBuffer> | null) => {
        if (this.#frame?.requestId !== requestId) return;
        this.#frame = undefined; signal.removeEventListener("abort", stop); resolve(this.#live(t) && !signal.aborted ? value : null);
      };
      const stop = () => { this.#cancelView(grant.grantId); cleanup(null); };
      this.#frame = { socket: t.socket, grantId: grant.grantId, requestId, stop, resolve: cleanup };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) { stop(); return; }
      try { t.socket.send(encodeBrowserOnlyFrameWire({ type: "frame", version: 1, requestId, grant })); }
      catch { stop(); }
    });
  }
  #cancelView(id: string, notify = true): void {
    const view = this.#view;
    if (view?.grantId !== id) return;
    this.#view = undefined;
    if (this.#frame?.grantId === id) this.#frame.resolve(null);
    try { if (notify && view.target.socket.readyState === 1)
      view.target.socket.send(encodeBrowserOnlyFrameWire({type:"cancel",version:1,grantId:id})); } catch {}
  }

  #openDesktop(s: DesktopControlSnapshot, id: string, signal: AbortSignal, expiresAtMs: number): Promise<boolean> | null {
    const t = this.#selectedTarget(s), r = t?.observation.receipt;
    if (!t || !r || signal.aborted || this.#control || !UUID.test(id) ||
        !this.#live(t) || expiresAtMs <= Date.now() || expiresAtMs > r.leaseExpiresAtMs ||
        !matchBrowserOnlyDesktopBinding({ ...s, policyRevision: s.sitePolicyRevision }, r)) return null;
    const { viewerProfileId: _p, keyFingerprint: _k, memberRevision: _revision, ...binding } = r;
    return new Promise(resolve => {
      const stop = () => this.#retireDesktop(id);
      const finish = (ok: boolean) => {
        const current = this.#control;
        if (!current || current.id !== id || current.confirmed) return;
        if (!ok || signal.aborted || !this.#live(t) || Date.now() >= expiresAtMs) { resolve(false); stop(); return; }
        current.confirmed = true; resolve(true);
      };
      const timeout = setTimeout(() => finish(false), Math.min(3000, expiresAtMs - Date.now()));
      this.#control = { target: t, id, expiresAtMs, signal, confirmed: false, finish,
        cleanup() { clearTimeout(timeout); signal.removeEventListener("abort", stop); resolve(false); } };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) return stop();
      try { t.socket.send(JSON.stringify({ type: "native-desktop-control-open", desktopId: id, expiresAtMs, binding })); }
      catch { stop(); }
    });
  }
  #retireDesktop(id: string): void {
    const c = this.#control;
    if (!c || c.id !== id) return;
    this.#control = undefined; c.cleanup();
    try { if (c.target.socket.readyState === 1)
      c.target.socket.send(JSON.stringify({ type: "native-desktop-control-retire", desktopId: id })); } catch {}
  }
  #sendDesktop(command: BrowserOnlyDesktopWireRequest, signal: AbortSignal, stillCurrent: () => boolean) {
    const c = this.#control;
    if (!c || !command.event.frameDigest) return null;
    const live = () => this.#control === c && c.confirmed && command.desktopId === c.id &&
      !c.signal.aborted && !signal.aborted && Date.now() < Math.min(c.expiresAtMs, command.expiresAtMs) &&
      this.#live(c.target) && stillCurrent() && matchBrowserOnlyDesktopBinding(command.binding, c.target.observation.receipt);
    return live() ? this.#desktopWire.dispatch(c.target.socket, command, signal, live) : null;
  }
}
function sameMember(m: NativeMemberObservationRow, r: ViewerReceipt): boolean {
  return m.ownerUserId === r.ownerUserId && m.runtimeId === r.runtimeId && m.registrationId === r.registrationId &&
    m.browserEpoch === r.browserEpoch && m.attemptId === r.attemptId && m.slotRevision === r.slotRevision &&
    m.connectionGeneration === r.connectionGeneration && m.member.taskId === r.taskId &&
    m.member.grantId === r.tabId && m.member.memberRevision === r.memberRevision && m.member.expiresAtMs === r.leaseExpiresAtMs;
}
