import { createBrowserLatencyRecorder, extensionLatencyMetrics } from "@mcp-access-stack/edge-protocol";
import { parseBrowserOnlyDesktopEvent, type BrowserOnlyDesktopEvent } from "@vs-code-gpt/shared/browser-only-desktop-input";
import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { cloudPublicOrigin, parseCloudNativeTabId, CLOUD_NATIVE_OPERATIONS, CLOUD_NATIVE_TAB_LIMIT, cloudViewerJpegSize } from "./personal-browser-cloud-policy.js";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import {
  AppError,
  browserOperationResultSchemas,
  containsBrowserEnterKey,
  decodeBrowserOnlyJpeg,
  browserPdfTransportResultSchema,
  findBrowserElements,
  projectBrowserSnapshot,
  sanitizeBrowserEvaluation,
  errorCodes,
  type BrowserConfirmationCategory,
  type BrowserExecutor,
  type BrowserDragInput,
  type BrowserFrameSequenceInput,
  type BrowserOperation,
  type OperationContext,
} from "@vs-code-gpt/shared";
import WebSocket, { WebSocketServer } from "ws";
import type {
  PersonalBrowserConnectionInfo,
  PersonalBrowserExecutor,
} from "../browser/browser-mode-router.js";
import {
  buildPersonalBrowserExtensionAssets,
  PERSONAL_BROWSER_CAPABILITIES,
  PERSONAL_BROWSER_REQUIRED_CAPABILITIES,
  PERSONAL_BROWSER_MUTATING_OPERATIONS,
  PERSONAL_BROWSER_PROTOCOL_VERSION,
  PERSONAL_BROWSER_EXTENSION_VERSION,
} from "./personal-browser-extension-assets.js";
import {
  PERSONAL_SITE_APPROVABLE_CATEGORIES,
  PersonalBrowserActionPolicy,
  type PersonalLegacyFrameTarget,
  type PersonalSiteApprovals,
  type PersonalSiteGrant,
} from "./personal-browser-action-policy.js";
import {
  PersonalBrowserRecorder,
  personalRecordingTransportSchema,
} from "./personal-browser-recording.js";
import { PersonalBrowserSnapshotState } from "./personal-browser-snapshot-state.js";
import type { ChatWake, ChatWakeStatus } from "./chat-wake.js";
import type { DesktopNotify } from "./desktop-notifier.js";
import { PersonalBrowserTaskInbox } from "./personal-browser-task-inbox.js";

// An explicit local development navigation grants only its exact web origin.
// Do not classify arbitrary DNS names, link-local infrastructure or redirects
// to another origin as local development authorization.
function isExplicitLocalDevelopmentOrigin(url?: string, requestedUrl?: string): boolean {
  if (!url || !requestedUrl) return false;
  try {
    const current = new URL(url);
    const requested = new URL(requestedUrl);
    if (!["http:", "https:"].includes(current.protocol) ||
        current.origin !== requested.origin || current.username || current.password ||
        requested.username || requested.password) return false;
    const host = current.hostname;
    if (host === "localhost" || host === "[::1]") return true;
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return false;
    const [a, b] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168);
  } catch {
    return false;
  }
}

const DEFAULT_PORT = 3361;
const DEFAULT_TIMEOUT_MS = 60_000;
const STAGED_UPLOAD_RETENTION_MS = 30 * 60 * 1_000;
const SCREENSHOT_MEMORY_RETENTION_MS = 30 * 60 * 1_000;
// Bound retained bytes rather than the number of captures.
const MAX_SCREENSHOT_MEMORY_BYTES = 128 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const EXTENSION_RELOAD_COOLDOWN_MS = 60_000;
const EXTENSION_RELOAD_MAX_ATTEMPTS = 3;
// A 12 MiB PDF needs up to 16 MiB of base64 transport. Other results retain their schemas.
const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
const ERROR_CODES = new Set<string>(errorCodes);
// Internal, bounded diagnostics; no peer-provided page or command payloads.
const PERSONAL_OPERATION_PHASES: Partial<Record<BrowserOperation, readonly string[]>> = {
  snapshot: ["queued", "ownership", "snapshot-settle", "snapshot-script", "snapshot-frames",
    "snapshot-frame-summary", "snapshot-point", "snapshot-ax"],
  screenshot: ["queued", "ownership", "debugger-attach", "cdp-enable", "cdp-layout",
    "cdp-dpr", "cdp-capture", "debugger-detach"],
  scroll: ["queued", "ownership", "scroll-preflight", "debugger-attach", "scroll-ax",
    "cdp-wheel", "debugger-detach"],
  click: ["queued", "ownership", "click-preflight", "debugger-attach", "cdp-move",
    "click-revalidate", "cdp-press", "cdp-release", "click-postcondition", "debugger-detach"],
};

interface PendingCall {
  cloudRequest?: Readonly<{ origin: string; taskId: string; context: OperationContext; signal: AbortSignal; tabId?: number }>;
  cloudAdmitted?: boolean;
  cloudTabId?: number;
  generation: number;
  operation: BrowserOperation;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
  abort?: () => void;
  timing?: unknown;
  responseBytes?: number;
  lastPhase?: string;
  phaseStartedAt?: number;
}

/** Process-local VM2 egress adapter. Caller arguments cannot supply it. */
/** Private, independently authenticated same-member refresh. The host
 * adapter verifies the owner/client/slot/runtime/epoch and standing native
 * authorization behind isCurrent; never construct this from a heartbeat. */
export type NativeCloudMemberRenewal = Readonly<{authorizationId:string;ownerScope:string;taskId:string;nativeTabId:string;
  origin:string;grantId:string;memberRevision:number;previousExpiresAtMs:number;expiresAtMs:number;
  signal:AbortSignal;isCurrent():boolean}>;
/** Authenticated control-plane revocation of this exact member, never a public tool. */
export type NativeCloudMemberRetirement=Readonly<{authorizationId:string;ownerScope:string;taskId:string;nativeTabId:string;
  origin:string;grantId:string;memberRevision:number;expiresAtMs:number;signal:AbortSignal;isCurrent():boolean}>;
export interface PersonalBrowserCloudPolicy {
  extensionPublicKey: string;
  /** Set only by protected bootstrap after actual browser-process kernel egress confinement. */
  publicSubresources?: true;
  admit(input: Readonly<{tabId: number; origin: string; taskId: string; context: OperationContext; signal: AbortSignal;
    grantId:string;memberRevision:1}>):
    Promise<Readonly<{expiresAtMs: number; lifetime:AbortSignal;release(): Promise<void>;confirmRetired():void;
      renew?(input:NativeCloudMemberRenewal):Promise<boolean>}> | null>;
  /** An uncertain retirement is a mandatory whole-slot fence. */
  failClosed(): void;
}
type CloudMember = Readonly<{ id: string; ownerScope: string; taskId: string; origin: string; generation: number;
  requestId: string; expiresAtMs: number; memberRevision:number;lifetime:AbortSignal;disposeLifetime():void;
  renewalSignal?:AbortSignal;disposeRenewal?():void;release(): Promise<void>;confirmRetired():void;renew?(input:NativeCloudMemberRenewal):Promise<boolean>;
  timer: ReturnType<typeof setTimeout>; selection: NativeCloudViewerSelection; selectionEnd: AbortController }>;
/** Private live provider witness. The public viewer uses viewerTabId alias, never the native personal tab ID. */
export type NativeCloudViewerSelection = Readonly<{ ownerScope:string; taskId:string; nativeTabId:string;
  viewerTabId:string; originSha256:string; selectionRevision:number; memberRevision:number;generation:number; expiresAtMs:number; ended:AbortSignal }>;
type NativeViewerFrame = Readonly<{at:number;width:number;height:number}>;
export interface PersonalBrowserBridgeOptions {
  cloudPolicy?: PersonalBrowserCloudPolicy;
  stateRoot: string;
  ownerInputOrigin?: string;
  port?: number;
  log?: (entry: Record<string, unknown>) => void;
  /** Called whenever the number of popup messages waiting for the agent changes. */
  onUserMessagesPending?: (pending: number) => void;
  /** Wakes the ChatGPT conversation when a message or a handed-back tab waits for the agent. */
  chatWake?: Pick<ChatWake, "queue" | "resolveHandback" | "setEnabled">;
  /** A Windows notification when the agent asks the user something in the card. */
  notify?: DesktopNotify;
  /** A message was just written in the reply card, before its wake is queued. */
  onCardMessage?: (messageId: string) => Promise<void>;
}

export class PersonalBrowserBridge implements PersonalBrowserExecutor {
  readonly extensionDirectory: string;
  readonly port: number;

  private readonly pending = new Map<string, PendingCall>();
  private readonly cloudMembers = new Map<number, CloudMember>();
  private cloudSelectionRevision = 0;
  private readonly confirmedCloudMembers = new Set<string>();
  private readonly cloudRenewalIds=new Map<string,number>();
  private readonly cloudRenewing=new Set<number>();
  private readonly cloudRenewalAcks=new Map<string,{message:Readonly<Record<string,unknown>>;finish(ok:boolean):void}>();
  private readonly cloudRevocationAcks=new Map<string,{id:string;tabId:number;generation:number;finish(ok:boolean):void}>();
  private readonly cloudViewerFrames = new WeakMap<NativeCloudViewerSelection,Map<string,NativeViewerFrame>>();
  private readonly cloudViewerContext = new WeakMap<OperationContext,{current:()=>boolean;frameDigest?:string;eventId?:string}>();
  private cloudDesktop?: Readonly<{selection:NativeCloudViewerSelection; current():boolean; close():void}>;
  private cloudExtensionOrigin?: string;
  private cloudAdmissionPending = false;
  private cloudPeerAccepted = false;
  private readonly cloudRetired = new Map<string,{tabId:number;generation:number;ownerScope:string;taskId:string;origin:string;
    memberRevision:number;expiresAtMs:number;result:Promise<boolean>}>();
  private readonly actions = new PersonalBrowserActionPolicy();
  private readonly snapshots = new PersonalBrowserSnapshotState();
  private readonly inbox = new PersonalBrowserTaskInbox();
  // Messages that only rode on the result of another call: the agent may have
  // read past them, so the wake still writes them in once its turn ends.
  // Each question is notified once, however often the agent reads its answer.
  private readonly notifiedQuestions = new Set<string>();
  private readonly recorder: PersonalBrowserRecorder;
  private readonly coordinateClicks = new Map<string, { x: number; y: number; ref?: string; url: string; pixel?: true }>();
  private readonly pixelEvidence = new Map<string, { url: string; observedAt: number }>();
  private readonly coordinateDrags = new Map<string, {
    signature: string;
    from: { ref: string; x?: number; y?: number } | { x: number; y: number };
    to: { ref: string; x?: number; y?: number } | { x: number; y: number };
  }>();
  // Chrome reads uploaded files lazily (drop handlers, later form submits), so
  // staged copies outlive the call until their tab closes or retention ends.
  private readonly stagedUploads = new Map<string, { tabId: string; timer: NodeJS.Timeout }>();
  // Captures remain only in this bridge process. The opaque handle is scoped
  // to the current session and can be used for a subsequent authorized upload.
  private readonly uploadableScreenshots = new Map<string, {
    bytes: Buffer; timer: ReturnType<typeof setTimeout>;
  }>();
  private retainedScreenshotBytes = 0;
  private expectedExtensionVersion = "";
  private observedExtensionVersion: string | undefined;
  private updatedExtensionNeedsSnapshot = false;
  private reloadPending = false;
  private reloadReason: string | undefined;
  private reloadAttempts = 0;
  private lastReloadAt = 0;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private socket: WebSocket | undefined;
  private socketGeneration = 0;
  private nextConnectionGeneration = 0;
  private peerInfo: PersonalBrowserConnectionInfo | undefined;
  private server: WebSocketServer | undefined;
  private token = "";
  private closed = false;
  private readonly recordLatency: ReturnType<typeof createBrowserLatencyRecorder>;

  private constructor(private readonly options: PersonalBrowserBridgeOptions) {
    this.recordLatency = createBrowserLatencyRecorder(e => options.log?.(e), "bridge");
    this.port = options.port ?? DEFAULT_PORT;
    this.extensionDirectory = path.join(
      path.resolve(options.stateRoot),
      "browser",
      "personal-extension",
    );
    this.recorder = new PersonalBrowserRecorder(
      path.join(path.resolve(options.stateRoot), "browser", "personal-artifacts"),
      {
        start: (input, context) => this.call("videoStart", input, context),
        stop: (input, context) => this.call("videoStop", input, context),
      },
    );
  }

  static async start(
    options: PersonalBrowserBridgeOptions,
  ): Promise<PersonalBrowserBridge> {
    const bridge = new PersonalBrowserBridge(options);
    await bridge.initialize();
    return bridge;
  }

  isConnected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN && this.peerInfo !== undefined;
  }

  /** Cloud host readiness is narrower than the ordinary local bridge handshake. */
  isCloudReady(): boolean {
    return !!this.options.cloudPolicy && this.cloudPeerAccepted && !this.closed && !this.reloadPending && this.isConnected();
  }
  isCloudSubresourceReady(): boolean {
    return this.options.cloudPolicy?.publicSubresources===true && this.isCloudReady();
  }

  async waitForCloudReady(signal: AbortSignal, deadlineAtMs: number): Promise<boolean> {
    if (!this.options.cloudPolicy || !Number.isSafeInteger(deadlineAtMs)) return false;
    while (!signal.aborted && !this.closed && Date.now()<deadlineAtMs) {
      if (this.isCloudReady()) return true;
      if (this.cloudPeerAccepted && !this.isConnected()) return false;
      await new Promise<void>(resolve=>setTimeout(resolve,Math.min(50,Math.max(1,deadlineAtMs-Date.now()))));
    }
    return false;
  }

  connectionInfo(): PersonalBrowserConnectionInfo {
    const reloadInfo = {
      expectedExtensionVersion: this.expectedExtensionVersion,
      reloadPending: this.reloadPending,
      ...(this.reloadReason ? { reloadReason: this.reloadReason } : {}),
    };
    if (this.isConnected() && this.peerInfo) {
      return { ...this.peerInfo, capabilities: [...this.peerInfo.capabilities], ...reloadInfo };
    }
    return {
      connected: false,
      browser: "chrome",
      profile: "personal",
      protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
      capabilities: [...PERSONAL_BROWSER_CAPABILITIES],
      ...(this.observedExtensionVersion ? { extensionVersion: this.observedExtensionVersion } : {}),
      ...reloadInfo,
    };
  }

  /** Only used by the authenticated provider peer, never an MCP tool or public HTTP request. */
  readCloudViewerSelection(input:Readonly<{ownerScope:string;taskId:string;nativeTabId?:string;viewerTabId?:string}>):NativeCloudViewerSelection|null {
    if (!this.isCloudReady() || (input.nativeTabId===undefined)===(input.viewerTabId===undefined)) return null;
    const member=input.nativeTabId!==undefined
      ? this.cloudMembers.get(parseCloudNativeTabId(input.nativeTabId) ?? NaN)
      : [...this.cloudMembers.values()].find(m=>m.id===input.viewerTabId);
    return member && member.ownerScope===input.ownerScope && member.taskId===input.taskId &&
      this.cloudSelectionCurrent(member.selection) ? member.selection : null;
  }
  /** Trusted peer observation after an actual native open/navigate result;
   * never serialize raw native ID/origin inside public MCP JSON. */
  readCloudMemberObservation(input:Readonly<{ownerScope:string;taskId:string;nativeTabId:string}>) {
    const tabId=parseCloudNativeTabId(input.nativeTabId);
    if(tabId===null || this.cloudRenewing.has(tabId))return null;
    const selection=this.readCloudViewerSelection(input),member=this.cloudMembers.get(tabId);
    return selection && member && member.selection===selection ? Object.freeze({taskId:member.taskId,nativeTabId:selection.nativeTabId,
      origin:member.origin,grantId:member.id,memberRevision:member.memberRevision,expiresAtMs:member.expiresAtMs}) : null;
  }
  private cloudSelectionCurrent(selection:NativeCloudViewerSelection):boolean {
    const member=this.cloudMembers.get(parseCloudNativeTabId(selection.nativeTabId) ?? NaN);
    return this.isCloudReady() && member?.selection===selection && this.confirmedCloudMembers.has(member.id) && member.generation===this.socketGeneration &&
      !member.lifetime.aborted && !member.renewalSignal?.aborted && !selection.ended.aborted && selection.expiresAtMs>Date.now();
  }
  /** Reuse the native screenshot pipeline, but never mint an artifact handle or
   * assistant pixel-click evidence from a watch-only frame. */
  async captureCloudViewerJpeg(selection:NativeCloudViewerSelection,signal:AbortSignal,stillAuthorized:()=>boolean):
    Promise<Uint8Array<ArrayBuffer>|null> {
    const current=()=>!signal.aborted && this.cloudSelectionCurrent(selection) && stillAuthorized()===true;
    try {
      if(!current())return null;
      const combined=AbortSignal.any([signal,selection.ended]);
      const context:OperationContext={ownerScope:selection.ownerScope,signal:combined};
      this.cloudViewerContext.set(context,{current});
      const result=await this.call("screenshot",{tabId:selection.nativeTabId,fullPage:false,scale:"css",__cloudViewerFrame:true},context);
      const frame=result as typeof result & {mimeType?:string;contentBase64?:string};
      if(!current() || frame.tabId!==selection.nativeTabId || frame.mimeType!=="image/jpeg")return null;
      const bytes=decodeBrowserOnlyJpeg(frame.contentBase64);
      const size=bytes && cloudViewerJpegSize(bytes);
      if(!bytes || !size || !current())return null;
      const digest=createHash("sha256").update(bytes).digest("hex");
      const frames=this.cloudViewerFrames.get(selection)??new Map<string,NativeViewerFrame>();
      const now=Date.now();
      for(const [id,frame] of frames)if(now-frame.at>5000)frames.delete(id);
      if(frames.size>=128 || frames.has(digest))return null;
      frames.set(digest,{...size,at:now});
      this.cloudViewerFrames.set(selection,frames);
      return bytes;
    } catch { return null; }
  }
  /** Existing desktop PoP authority MUST own the supplied lifetime and check.
   * Watch-only sessions never receive this method's opaque control handle. */
  createCloudDesktopControl(selection:NativeCloudViewerSelection,lifetime:AbortSignal,stillAuthorized:()=>boolean) {
    const current=()=>!lifetime.aborted && this.cloudSelectionCurrent(selection) && stillAuthorized()===true;
    if(this.cloudDesktop || !current())return null;
    let busy=false, closed=false;
    const close=()=>{ closed=true; lifetime.removeEventListener("abort",close); selection.ended.removeEventListener("abort",close);
      if(this.cloudDesktop===control)delete this.cloudDesktop; };
    const control=Object.freeze({selection,current:()=>!closed && current(),close});
    this.cloudDesktop=control;
    lifetime.addEventListener("abort",close,{once:true});
    selection.ended.addEventListener("abort",close,{once:true});
    const dispatch=async(value:BrowserOnlyDesktopEvent,signal:AbortSignal,expiresAtMs:number):Promise<"applied"|"refused"|"uncertain">=>{
      const event=parseBrowserOnlyDesktopEvent(value);
      const live=()=>this.cloudDesktop===control && control.current() && !signal.aborted && Date.now()<expiresAtMs;
      if(busy || !event || !Number.isSafeInteger(expiresAtMs) || !live() || expiresAtMs-Date.now()>1000)return "refused";
      const digest=event.frameDigest;
      const frames=this.cloudViewerFrames.get(selection);
      const frame=typeof digest==="string"?frames?.get(digest):undefined;
      if(!frame || !digest || Date.now()-frame.at>5000 ||
          ((event.kind==="click" || event.kind==="scroll") && (event.width!==frame.width || event.height!==frame.height)))return "refused";
      if(event.kind==="scroll" && event.deltaX!==0 && event.deltaY!==0)return "refused";
      // One exact displayed frame authorizes at most one PC action; a fresh
      // paint is required after any attempted input, even an uncertain one.
      frames!.delete(digest);
      busy=true;
      let started=false;
      try {
        const context:OperationContext={ownerScope:selection.ownerScope,
          signal:AbortSignal.any([lifetime,selection.ended,signal,AbortSignal.timeout(Math.max(1,expiresAtMs-Date.now()))])};
        this.cloudViewerContext.set(context,{current:live,frameDigest:digest,eventId:randomUUID()});
        const tabId=selection.nativeTabId;
        // Native action policy re-observes the actual tab before any action.
        // A watch JPEG cannot provide a confirmation or script authority.
        this.coordinateClicks.delete(tabId);
        this.pixelEvidence.delete(tabId);
        await this.snapshot({tabId,forceFull:true,...(event.kind==="click"?{point:{x:event.x,y:event.y}}:{})},context);
        if(!live())return "refused";
        started=true;
        if(event.kind==="click") await this.click({tabId,x:event.x,y:event.y,button:"left",clickCount:1},context);
        else if(event.kind==="scroll") {
          const delta=event.deltaX||event.deltaY;
          const direction=event.deltaX?(delta>0?"right":"left"):(delta>0?"down":"up");
          await this.scroll({tabId,x:event.x,y:event.y,direction,amount:Math.abs(delta)},context);
        } else if(event.kind==="key") await this.press({tabId,key:event.key},context);
        else await this.type({tabId,text:event.text,submit:false},context);
        // No replay even if the owner, slot or DOM disappeared after dispatch.
        return live()?"applied":"uncertain";
      } catch { return started?"uncertain":"refused"; }
      finally { busy=false; }
    };
    return Object.freeze({dispatch,close});
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.reloadTimer);
    const socket = this.socket;
    this.socket = undefined;
    this.socketGeneration = 0;
    this.peerInfo = undefined;
    this.cloudDesktop?.close();
    await this.retireCloudMembers();
    this.actions.clear();
    this.snapshots.clear();
    this.coordinateClicks.clear();
    this.pixelEvidence.clear();
    this.coordinateDrags.clear();
    await this.releaseStagedUploads();
    for (const shot of this.uploadableScreenshots.values()) clearTimeout(shot.timer);
    this.uploadableScreenshots.clear();
    this.retainedScreenshotBytes = 0;
    await this.recorder.close();
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.close(1000, "MCP V3 companion shutdown");
    }
    this.rejectPending(
      new AppError("BROWSER_DISCONNECTED", "The personal browser bridge was closed."),
    );
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  status(..._args: Parameters<BrowserExecutor["status"]>): ReturnType<BrowserExecutor["status"]> {
    throw unsupported("browser_status");
  }

  connect(..._args: Parameters<BrowserExecutor["connect"]>): ReturnType<BrowserExecutor["connect"]> {
    throw unsupported("browser_connect");
  }

  tabs(...args: Parameters<BrowserExecutor["tabs"]>): ReturnType<BrowserExecutor["tabs"]> {
    return this.call("tabs", args[0], args[1]);
  }

  async selectTab(...args: Parameters<BrowserExecutor["selectTab"]>): ReturnType<BrowserExecutor["selectTab"]> {
    const result = await this.call("selectTab", args[0], args[1]);
    this.actions.observeTab(result.tab);
    return result;
  }

  async viewport(...args: Parameters<BrowserExecutor["viewport"]>): ReturnType<BrowserExecutor["viewport"]> {
    return this.call("viewport", args[0], args[1]);
  }

  async dialog(...args: Parameters<BrowserExecutor["dialog"]>): ReturnType<BrowserExecutor["dialog"]> {
    const [input, context] = args;
    if (input.action === "respond") {
      const observed = await this.call("dialog", { tabId: input.tabId, action: "inspect" }, context);
      if (observed.state !== "open" || observed.message !== input.expectedMessage) {
        throw new AppError("BROWSER_CONFIRMATION_INVALID", "Inspected dialog changed before response.");
      }
      this.actions.authorizeDialogResponse(input, observed);
    }
    return this.call("dialog", input, context);
  }

  async open(...args: Parameters<BrowserExecutor["open"]>): ReturnType<BrowserExecutor["open"]> {
    const result = await this.call("open", args[0], args[1]);
    this.actions.observeTab(result.tab);
    return result;
  }

  openAuthorizedSite(
    ..._args: Parameters<BrowserExecutor["openAuthorizedSite"]>
  ): ReturnType<BrowserExecutor["openAuthorizedSite"]> {
    throw unsupported("browser_open_authorized_site");
  }

  async navigate(...args: Parameters<BrowserExecutor["navigate"]>): ReturnType<BrowserExecutor["navigate"]> {
    const result = await this.call("navigate", args[0], args[1]);
    this.actions.discard([args[0].tabId]);
    this.snapshots.discard(args[0].tabId);
    this.coordinateClicks.delete(args[0].tabId);
    this.pixelEvidence.delete(args[0].tabId);
    this.coordinateDrags.delete(args[0].tabId);
    this.actions.observeTab(result.tab);
    return result;
  }

  async snapshot(...args: Parameters<BrowserExecutor["snapshot"]>): ReturnType<BrowserExecutor["snapshot"]> {
    const [input, context] = args;
    if (input.includeAccessibility && !this.peerInfo?.capabilities.includes("cdpAccessibilityV1")) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Personal Chrome extension must support cdpAccessibilityV1. Reload the updated extension.");
    }
    const filtered = input.filter !== undefined || input.depth !== undefined ||
      input.refId !== undefined || input.maxChars !== undefined || input.point !== undefined;
    const result = await this.call("snapshot", {
      tabId: input.tabId,
      ...(filtered || input.forceFull ? { forceFull: true } : {}),
      ...(input.filter === "interactive" ? { compact: true } : {}),
      ...(input.includeAccessibility ? { includeAccessibility: true } : {}),
      ...(input.point ? { point: input.point } : {}),
    }, context);
    // The original authenticated refs, not the projected text, own the guards.
    this.actions.observeSnapshot(result);
    this.updatedExtensionNeedsSnapshot = false;
    const tracked = this.snapshots.observe(result, {
      ...input,
      ...(filtered ? { forceFull: true } : {}),
    });
    return projectBrowserSnapshot(tracked, input);
  }

  async find(...args: Parameters<BrowserExecutor["find"]>): ReturnType<BrowserExecutor["find"]> {
    // Refresh through the extension on each search: returned refs are live and
    // stay under the same tab ownership and navigation checks as snapshots.
    const [input, context] = args;
    const snapshot = await this.snapshot({ tabId: input.tabId, forceFull: true }, context);
    return {
      tabId: input.tabId,
      url: snapshot.url,
      matches: findBrowserElements(snapshot.refs, input.query, input.role, input.limit),
    };
  }

  async evaluate(...args: Parameters<BrowserExecutor["evaluate"]>): ReturnType<BrowserExecutor["evaluate"]> {
    const [input, context] = args;
    // Only the updated extension advertises scoped automatic script access.
    // Consult live inventory instead of retaining a grant after unsharing.
    let sharedAccess = false;
    if (this.peerInfo?.capabilities.includes("sharedScriptAccessV1")) {
      const inventory = await this.call("tabs", {}, context);
      const tab = inventory.tabs.find(entry => entry.tabId === input.tabId);
      if (!tab) throw new AppError("TAB_NOT_OWNED", "The tab is no longer shared with MCP.");
      this.actions.observeTab(tab);
      sharedAccess = tab.ownership === "user" || tab.localHtmlShared === true ||
        (tab.ownership === "mcp" && isExplicitLocalDevelopmentOrigin(tab.url, tab.requestedUrl));
    }
    const guard = this.actions.guardEvaluate(input, sharedAccess);
    const output = await this.call("evaluate", { ...input, guard }, context);
    return { tabId: args[0].tabId, value: sanitizeBrowserEvaluation(output.value) };
  }

  async click(...args: Parameters<BrowserExecutor["click"]>): ReturnType<BrowserExecutor["click"]> {
    this.requireGuardedActions();
    const [input, context] = args;
    if (input.expect && !this.peerInfo?.capabilities.includes("clickPostconditionV1")) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Click verification requires an updated personal Chrome extension. No click was dispatched.");
    }
    let ref = input.ref;
    if (!ref) {
      if (input.x === undefined || input.y === undefined) {
        throw new AppError("INVALID_ARGUMENT", "Provide ref or viewport CSS x/y coordinates.");
      }
      let point = this.coordinateClicks.get(input.tabId);
      if (!point || point.x !== input.x || point.y !== input.y) {
        const snapshot = await this.snapshot({
          tabId: input.tabId, point: { x: input.x, y: input.y },
          filter: "interactive", maxChars: 3500, forceFull: true,
        }, context);
        if (snapshot.pointTarget) {
          point = { x: input.x, y: input.y, ref: snapshot.pointTarget.ref, url: snapshot.url };
        } else {
          const evidence = this.pixelEvidence.get(input.tabId);
          if (!evidence || evidence.url !== snapshot.url || Date.now() - evidence.observedAt > 60_000) {
            throw new AppError("ACTION_BLOCKED_BY_POLICY",
              "Capture a fresh browser_screenshot on the current tab before clicking a pixel with no semantic reference.");
          }
          point = { x: input.x, y: input.y, url: snapshot.url, pixel: true };
        }
        this.coordinateClicks.set(input.tabId, point);
      }
      if (point.pixel) {
        const evidence = this.pixelEvidence.get(input.tabId);
        if (!evidence || evidence.url !== point.url || Date.now() - evidence.observedAt > 60_000) {
          this.coordinateClicks.delete(input.tabId);
          throw new AppError("ACTION_BLOCKED_BY_POLICY", "Pixel click requires a screenshot captured in the past minute.");
        }
        // Read-only hit-test in the actual child frame before classifying a
        // physical click. Unknown targets retain the one-use confirmation.
        const inspected = this.peerInfo?.capabilities.includes("legacyPixelInspectionV1") &&
          (input.button ?? "left") === "left" && (input.clickCount ?? 1) === 1 &&
          (input.modifiers ?? []).length === 0
          ? await this.call("click", { ...input, guard: { url: point.url }, phase: "inspect-pixel" }, context)
          : undefined;
        const guard = this.actions.guardPixelClick(input, point.url, inspected?.inspected);
        try {
          const result = await this.call("click", { ...input, guard }, context);
          this.coordinateClicks.delete(input.tabId);
          return result;
        } catch (error) {
          this.coordinateClicks.delete(input.tabId);
          throw error;
        }
      }
      ref = point.ref;
    }
    if (!ref) throw new AppError("LOCATOR_NOT_FOUND", "Missing actionable browser target.");
    const guardedInput = { ...input, ref };
    const previousPageInstanceId = this.snapshots.pageInstanceId(input.tabId);
    const guard = this.actions.guardClick(guardedInput);
    try {
      const result = await this.call("click", { ...guardedInput, guard }, context);
      this.coordinateClicks.delete(input.tabId);
      return result;
    } catch (error) {
      this.coordinateClicks.delete(input.tabId);
      const changedTarget = error instanceof AppError &&
        error.code === "BROWSER_CONFIRMATION_INVALID" &&
        (error.message === "Target preflight: target_changed. No click was dispatched." ||
         error.message === "Target preflight: stale_page. No click was dispatched." ||
         error.message === "Target preflight: stale_ref. No click was dispatched.");
      if (changedTarget) {
        // A client-side pushState keeps the same document and live element.
        // Only rebound against a verified identical page instance; classify
        // the now-current URL, label and risk before one retry.
        const fresh = await this.snapshot({ tabId: input.tabId, forceFull: true }, context);
        if (!fresh.refs.some((reference) => reference.ref === ref) ||
            ((error.message.includes("stale_page") || error.message.includes("stale_ref")) &&
              (!previousPageInstanceId || fresh.pageInstanceId !== previousPageInstanceId))) throw error;
        const rebound = this.actions.guardClick(guardedInput);
        return this.call("click", { ...guardedInput, guard: rebound }, context);
      }
      throw error;
    }
  }

  async hover(...args: Parameters<BrowserExecutor["hover"]>): ReturnType<BrowserExecutor["hover"]> {
    this.requireGuardedActions();
    const [input, context] = args;
    let ref = input.ref;
    if (!ref) {
      if (input.x === undefined || input.y === undefined) {
        throw new AppError("INVALID_ARGUMENT", "Provide ref or viewport CSS x/y coordinates.");
      }
      const snapshot = await this.snapshot({
        tabId: input.tabId, point: { x: input.x, y: input.y }, forceFull: true,
      }, context);
      ref = snapshot.pointTarget?.ref;
      if (!ref) {
        const evidence = this.pixelEvidence.get(input.tabId);
        if (!evidence || evidence.url !== snapshot.url || Date.now() - evidence.observedAt > 60_000) {
          throw new AppError("ACTION_BLOCKED_BY_POLICY", "Capture a fresh browser_screenshot before hovering inside an unobserved frame.");
        }
        const guard = this.actions.guardPixelHover(input, snapshot.url);
        return this.call("hover", { ...input, guard }, context);
      }
    }
    const guard = this.actions.guardReference(input.tabId, ref);
    return this.call("hover", { ...input, ref, guard }, context);
  }

  async drag(...args: Parameters<BrowserExecutor["drag"]>): ReturnType<BrowserExecutor["drag"]> {
    this.requireGuardedActions();
    const [input, context] = args;
    const signature = JSON.stringify([input.from, input.to, input.steps ?? 10]);
    let cached = this.coordinateDrags.get(input.tabId);
    if (!cached || cached.signature !== signature) {
      const resolve = async (endpoint: BrowserDragInput["from"]) => {
        if ("ref" in endpoint) return { ref: endpoint.ref };
        const snapshot = await this.snapshot({
          tabId: input.tabId, point: { x: endpoint.x, y: endpoint.y }, forceFull: true,
        }, context);
        if (snapshot.pointTarget) {
          return { x: endpoint.x, y: endpoint.y, ref: snapshot.pointTarget.ref };
        }
        const evidence = this.pixelEvidence.get(input.tabId);
        if (!evidence || evidence.url !== snapshot.url || Date.now() - evidence.observedAt > 60_000) {
          throw new AppError("ACTION_BLOCKED_BY_POLICY",
            "Capture a fresh browser_screenshot before dragging a pixel with no semantic reference.");
        }
        return { x: endpoint.x, y: endpoint.y };
      };
      cached = { signature, from: await resolve(input.from), to: await resolve(input.to) };
      this.coordinateDrags.set(input.tabId, cached);
    }
    const resolved = { ...input, from: cached.from, to: cached.to };
    const hasPixel = !("ref" in cached.from) || !("ref" in cached.to);
    let guards: { fromGuard: import("./personal-browser-action-policy.js").PersonalActionGuard;
      toGuard: import("./personal-browser-action-policy.js").PersonalActionGuard };
    if (hasPixel) {
      const evidence = this.pixelEvidence.get(input.tabId);
      if (!evidence || Date.now() - evidence.observedAt > 60_000) {
        this.coordinateDrags.delete(input.tabId);
        throw new AppError("ACTION_BLOCKED_BY_POLICY", "Pixel drag requires a screenshot from the past minute.");
      }
      guards = this.actions.guardPixelDrag(resolved, evidence.url);
    } else {
      guards = this.actions.guardDrag(resolved);
    }
    try {
      const result = await this.call("drag", { ...resolved, ...guards }, context);
      this.coordinateDrags.delete(input.tabId);
      return result;
    } catch (error) {
      this.coordinateDrags.delete(input.tabId);
      throw error;
    }
  }

  async scroll(...args: Parameters<BrowserExecutor["scroll"]>): ReturnType<BrowserExecutor["scroll"]> {
    const guard = args[0].ref
      ? this.actions.guardReference(args[0].tabId, args[0].ref)
      : this.actions.guardPage(args[0].tabId);
    return this.call("scroll", { ...args[0], guard }, args[1]);
  }

  async fill(...args: Parameters<BrowserExecutor["fill"]>): ReturnType<BrowserExecutor["fill"]> {
    this.requireGuardedActions();
    const guard = this.actions.guardFill(args[0]);
    return this.call("fill", { ...args[0], guard }, args[1]);
  }

  async formInput(...args: Parameters<BrowserExecutor["formInput"]>): ReturnType<BrowserExecutor["formInput"]> {
    this.requireGuardedActions();
    const guard = this.actions.guardFormInput(args[0]);
    return this.call("formInput", { ...args[0], guard }, args[1]);
  }

  async type(...args: Parameters<BrowserExecutor["type"]>): ReturnType<BrowserExecutor["type"]> {
    this.requireGuardedActions();
    const guard = this.actions.guardType(args[0]);
    return this.call("type", { ...args[0], guard }, args[1]);
  }

  async press(...args: Parameters<BrowserExecutor["press"]>): ReturnType<BrowserExecutor["press"]> {
    this.requireGuardedActions();
    const guard = this.actions.guardPress(args[0]);
    return this.call("press", { ...args[0], guard }, args[1]);
  }

  async wait(...args: Parameters<BrowserExecutor["wait"]>): ReturnType<BrowserExecutor["wait"]> {
    const result = await this.call("wait", args[0], args[1]);
    if (args[0].forUser !== undefined && result.completed === true) this.options.chatWake?.resolveHandback(args[0].tabId);
    if (args[0].forUser !== undefined) {
      // The user may have navigated or changed the page while they had the turn.
      const tabId = args[0].tabId;
      this.actions.discard([tabId]);
      this.snapshots.discard(tabId);
      this.coordinateClicks.delete(tabId);
      this.pixelEvidence.delete(tabId);
      this.coordinateDrags.delete(tabId);
    }
    return result;
  }

  extract(...args: Parameters<BrowserExecutor["extract"]>): ReturnType<BrowserExecutor["extract"]> {
    return this.call("extract", args[0], args[1]);
  }

  async sequence(...args: Parameters<BrowserExecutor["sequence"]>): ReturnType<BrowserExecutor["sequence"]> {
    this.requireGuardedActions();
    const [input, context] = args;
    const resolvePoint = async (x: number, y: number): Promise<string> => {
      const snapshot = await this.snapshot({
        tabId: input.tabId, point: { x, y }, forceFull: true,
      }, context);
      if (!snapshot.pointTarget?.ref) {
        throw new AppError("LOCATOR_NOT_FOUND", "Sequence point does not resolve to a current actionable control.");
      }
      return snapshot.pointTarget.ref;
    };
    const resolvedSteps: typeof input.steps = [];
    for (const step of input.steps) {
      if (step.action === "hover" && !step.ref && step.x !== undefined && step.y !== undefined) {
        const snapshot = await this.snapshot({ tabId: input.tabId,
          point: { x: step.x, y: step.y }, forceFull: true }, context);
        if (snapshot.pointTarget?.ref) {
          resolvedSteps.push({ ...step, ref: snapshot.pointTarget.ref });
        } else {
          const evidence = this.pixelEvidence.get(input.tabId);
          if (!evidence || evidence.url !== snapshot.url || Date.now() - evidence.observedAt > 60_000) {
            throw new AppError("ACTION_BLOCKED_BY_POLICY", "Sequence pixel hover requires a recent screenshot.");
          }
          resolvedSteps.push(step);
        }
      } else if (step.action === "drag") {
        const from = "ref" in step.from ? step.from : { ...step.from,
          ref: await resolvePoint(step.from.x, step.from.y) };
        const to = "ref" in step.to ? step.to : { ...step.to,
          ref: await resolvePoint(step.to.x, step.to.y) };
        resolvedSteps.push({ ...step, from, to });
      } else {
        resolvedSteps.push(step);
      }
    }
    // The agent receives bound confirmation errors directly; no Chrome UI wait.
    const steps = this.actions.guardSequence({ ...input, steps: resolvedSteps });
    const result = await this.call("sequence", { ...input, steps }, context);
    if (!input.finalScreenshot) return result;
    const screenshot = await this.screenshot({ tabId: input.tabId }, context);
    return { ...result, screenshot: { tabId: screenshot.tabId, path: screenshot.path,
      sizeBytes: screenshot.sizeBytes, ...(screenshot.imageContent ? { imageContent: screenshot.imageContent } : {}) } };
  }

  frameExtract(
    ...args: Parameters<NonNullable<BrowserExecutor["frameExtract"]>>
  ): ReturnType<NonNullable<BrowserExecutor["frameExtract"]>> {
    return this.call("frameExtract", args[0], args[1]);
  }

  // A failed observation cannot turn an already-dispatched click into a
  // repeatable failure. Report unavailable state rather than hiding it.
  private async legacyState(tabId: string, context?: OperationContext) {
    try {
      const snapshot = await this.snapshot({ tabId, forceFull: true, maxChars: 3500 }, context);
      return snapshot.state ?? { documentId: "unavailable", revision: 0,
        kind: "unavailable" as const, refsValid: false };
    } catch {
      return { documentId: "unavailable", revision: 0,
        kind: "unavailable" as const, refsValid: false };
    }
  }

  async frameClick(
    ...args: Parameters<NonNullable<BrowserExecutor["frameClick"]>>
  ): ReturnType<NonNullable<BrowserExecutor["frameClick"]>> {
    this.requireGuardedActions();
    const [input, context] = args;
    await this.ensureLegacyObservation(input.tabId, context);
    const guard = this.actions.guardPage(input.tabId);
    const result = await this.call("frameClick", { ...input, guard }, context);
    return { ...result, state: await this.legacyState(input.tabId, context) };
  }

  async frameFill(
    ...args: Parameters<NonNullable<BrowserExecutor["frameFill"]>>
  ): ReturnType<NonNullable<BrowserExecutor["frameFill"]>> {
    this.requireGuardedActions();
    const [input, context] = args;
    await this.ensureLegacyObservation(input.tabId, context);
    const guard = this.actions.guardPage(input.tabId);
    const result = await this.call("frameFill", { ...input, guard }, context);
    return { ...result, state: await this.legacyState(input.tabId, context) };
  }

  private async ensureLegacyObservation(tabId: string, context?: OperationContext): Promise<void> {
    if (!this.updatedExtensionNeedsSnapshot) {
      try { this.actions.guardPage(tabId); return; }
      catch (error) { if (!(error instanceof AppError) || error.code !== "INVALID_ARGUMENT") throw error; }
    }
    // Obtain the same authenticated snapshot internally rather than requiring
    // the caller to make a separate observation before using legacy locators.
    await this.snapshot({ tabId, filter: "interactive", maxChars: 3500 }, context);
  }

  profilePage(
    ...args: Parameters<NonNullable<BrowserExecutor["profilePage"]>>
  ): ReturnType<NonNullable<BrowserExecutor["profilePage"]>> {
    return this.call("profilePage", args[0], args[1]);
  }

  domIndex(
    ...args: Parameters<NonNullable<BrowserExecutor["domIndex"]>>
  ): ReturnType<NonNullable<BrowserExecutor["domIndex"]>> {
    return this.call("domIndex", args[0], args[1]);
  }

  async frameSequence(
    ...args: Parameters<NonNullable<BrowserExecutor["frameSequence"]>>
  ): ReturnType<NonNullable<BrowserExecutor["frameSequence"]>> {
    const [input, context] = args;
    if (input.steps.every((step) => READ_ONLY_FRAME_STEPS.has(step.action))) {
      return this.call("frameSequence", input, context);
    }
    this.requireGuardedActions();
    if (!this.peerInfo?.capabilities.includes("frameSequenceMutationsV1")) {
      throw unsupported("browser_frame_sequence_mutation");
    }
    // Two calls: a side-effect-free preflight describes every click/Enter
    // target, all required confirmations are bound before any is consumed,
    // and execution fails closed unless it observes the same targets.
    await this.ensureLegacyObservation(input.tabId, context);
    const guard = this.actions.guardPage(input.tabId);
    const preflight = await this.call("frameSequence", { ...input, guard, phase: "preflight" }, context);
    const targets = parseLegacyFrameTargets(input, preflight.steps);
    this.actions.guardFrameSequence(input, targets);
    const result = await this.call("frameSequence", { ...input, guard, phase: "execute", expectedTargets: targets }, context);
    return { ...result, state: await this.legacyState(input.tabId, context) };
  }

  async navigatePath(
    ...args: Parameters<NonNullable<BrowserExecutor["navigatePath"]>>
  ): ReturnType<NonNullable<BrowserExecutor["navigatePath"]>> {
    const [input, context] = args;
    this.requireGuardedActions();
    await this.ensureLegacyObservation(input.tabId, context);
    const guard = this.actions.guardPage(input.tabId);
    const authorized = this.actions.guardNavigatePath(input);
    const result = await this.call("navigatePath", { ...input, guard, authorized }, context);
    return { ...result, state: await this.legacyState(input.tabId, context) };
  }

  async screenshot(
    ...args: Parameters<BrowserExecutor["screenshot"]>
  ): ReturnType<BrowserExecutor["screenshot"]> {
    const result = await this.call("screenshot", args[0], args[1]);
    const transport = result as typeof result & {
      mimeType?: string;
      contentBase64?: string;
    };
    if (!transport.mimeType || !transport.contentBase64) {
      throw new AppError(
        "RELAY_PROTOCOL_ERROR",
        "Personal browser screenshot returned no image payload.",
      );
    }
    const bytes = Buffer.from(transport.contentBase64, "base64");
    if (bytes.length === 0 || bytes.toString("base64") !== transport.contentBase64) {
      throw new AppError(
        "RELAY_PROTOCOL_ERROR",
        "Personal browser screenshot returned invalid base64 image data.",
      );
    }
    const extension = transport.mimeType === "image/png"
      ? "png"
      : transport.mimeType === "image/webp"
        ? "webp"
        : "jpg";
    if (bytes.length > MAX_SCREENSHOT_MEMORY_BYTES) {
      throw new AppError("LIMIT_EXCEEDED", "Screenshot exceeds the in-memory capture budget.");
    }
    while (this.retainedScreenshotBytes + bytes.length > MAX_SCREENSHOT_MEMORY_BYTES) {
      const oldest = this.uploadableScreenshots.keys().next().value;
      if (!oldest) break;
      const old = this.uploadableScreenshots.get(oldest)!;
      clearTimeout(old.timer);
      this.retainedScreenshotBytes -= old.bytes.length;
      this.uploadableScreenshots.delete(oldest);
    }
    const handle = `personal://screenshot/${randomUUID()}.${extension}`;
    const timer = setTimeout(() => {
      if (this.uploadableScreenshots.delete(handle)) this.retainedScreenshotBytes -= bytes.length;
    }, SCREENSHOT_MEMORY_RETENTION_MS);
    timer.unref();
    this.uploadableScreenshots.set(handle, { bytes, timer });
    this.retainedScreenshotBytes += bytes.length;
    // A screenshot is a prerequisite for pixel-only actions, never a grant.
    // The separate one-use confirmation is still required for every click.
    try {
      const { url } = this.actions.guardPage(args[0].tabId);
      this.pixelEvidence.set(args[0].tabId, { url, observedAt: Date.now() });
    } catch {
      this.pixelEvidence.delete(args[0].tabId);
    }
    return {
      ...transport,
      path: handle,
      sizeBytes: bytes.length,
    };
  }

  async goBack(...args: Parameters<BrowserExecutor["goBack"]>): ReturnType<BrowserExecutor["goBack"]> {
    const result = await this.call("goBack", args[0], args[1]);
    this.actions.discard([args[0].tabId]);
    this.snapshots.discard(args[0].tabId);
    this.coordinateClicks.delete(args[0].tabId);
    this.pixelEvidence.delete(args[0].tabId);
    this.coordinateDrags.delete(args[0].tabId);
    this.actions.observeTab(result.tab);
    return result;
  }

  async goForward(
    ...args: Parameters<BrowserExecutor["goForward"]>
  ): ReturnType<BrowserExecutor["goForward"]> {
    const result = await this.call("goForward", args[0], args[1]);
    this.actions.discard([args[0].tabId]);
    this.snapshots.discard(args[0].tabId);
    this.coordinateClicks.delete(args[0].tabId);
    this.pixelEvidence.delete(args[0].tabId);
    this.coordinateDrags.delete(args[0].tabId);
    this.actions.observeTab(result.tab);
    return result;
  }

  async closeTab(...args: Parameters<BrowserExecutor["closeTab"]>): ReturnType<BrowserExecutor["closeTab"]> {
    const result = await this.call("closeTab", args[0], args[1]);
    await this.releaseStagedUploads([args[0].tabId]);
    this.actions.discard([args[0].tabId]);
    this.snapshots.discard(args[0].tabId);
    this.pixelEvidence.delete(args[0].tabId);
    this.coordinateClicks.delete(args[0].tabId);
    return result;
  }

  async userMessages(
    ...args: Parameters<NonNullable<BrowserExecutor["userMessages"]>>
  ): ReturnType<NonNullable<BrowserExecutor["userMessages"]>> {
    const [input, context] = args;
    // The messages wait here, in the companion: the reply card in the chat
    // reaches them with Chrome closed. Only the popup's copy of the question
    // needs the extension.
    const socket = this.socket;
    const popup = socket?.readyState === WebSocket.OPEN && this.peerInfo?.capabilities.includes("taskMessagesV1") === true;
    const scope = input.taskId === undefined ? {} : { taskId: input.taskId };
    const all = input.taskId === undefined;
    let asked = false;
    if (input.question !== undefined && input.taskId !== undefined) {
      const choices = (input.options ?? []).map((option, index) => `${String.fromCharCode(65 + index)}) ${option}`);
      const question = [input.question, ...choices].join("\n");
      if (popup) socket!.send(JSON.stringify({ type: "task-question", taskId: input.taskId, question }));
      const key = `${input.taskId}\n${question}`;
      if (!this.notifiedQuestions.has(key)) {
        this.notifiedQuestions.add(key);
        while (this.notifiedQuestions.size > 50) this.notifiedQuestions.delete(this.notifiedQuestions.values().next().value!);
        try {
          this.options.notify?.({
            title: choices.length > 0 ? "O agente espera sua escolha" : "O agente fez uma pergunta",
            body: `${question}\n\nResponda no cartão da conversa no ChatGPT.`,
          });
        } catch {
          // The card and the popup still show the question.
        }
      }
      asked = true;
    }
    let waitMs = input.waitMs ?? 0;
    const deadlineAt = context?.deadline?.deadlineAt;
    if (deadlineAt) {
      const remainingMs = Date.parse(deadlineAt) - Date.now() - 1_000;
      if (Number.isFinite(remainingMs)) waitMs = Math.min(waitMs, Math.max(0, remainingMs));
    }
    await this.inbox.waitFor(scope, all, waitMs, context?.signal);
    const messages = this.deliverUserMessages(this.inbox.take(scope, all), true);
    return { messages, ...(asked ? { asked: true } : {}) };
  }

  // What the user writes in the reply card in the ChatGPT conversation joins
  // the popup's messages, and the extension shows it in the popup as sent.
  async postUserMessage(
    ...args: Parameters<NonNullable<BrowserExecutor["postUserMessage"]>>
  ): ReturnType<NonNullable<BrowserExecutor["postUserMessage"]>> {
    const [input] = args;
    const message = {
      id: input.id ?? `msg_${randomUUID()}`,
      text: input.text,
      sentAt: new Date().toISOString(),
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    };
    const known = this.inbox.knows(message.id);
    const { added } = this.inbox.accept({ messages: [message] });
    if (added > 0) this.options.onUserMessagesPending?.(this.inbox.size);
    if (added > 0) {
      await this.options.onCardMessage?.(message.id).catch(() => undefined);
      this.options.chatWake?.queue({ kind: "message", messageId: message.id, text: message.text,
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }) });
    }
    const socket = this.socket;
    if (added > 0 && socket?.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "task-messages-external", message }));
      } catch {
        // The message is already waiting here; the popup only misses its copy.
      }
    }
    // The card resends the same id for transport acknowledgement, not proof the model read it:
    // a message already here was accepted then, and never goes in twice.
    return { id: message.id, accepted: added > 0 || known, delivered: known && !this.inbox.holds(message.id) };
  }

  takeUserMessages(
    ...args: Parameters<NonNullable<BrowserExecutor["takeUserMessages"]>>
  ): ReturnType<NonNullable<BrowserExecutor["takeUserMessages"]>> {
    // Only the extension that announced taskMessagesV1 sends messages, so an older one simply has none.
    const [scope] = args;
    const messages = this.deliverUserMessages(this.inbox.take(scope, scope.taskId === undefined && scope.tabId === undefined), true);
    return messages;
  }

  // Tells the extension which messages reached the agent, so the popup shows
  // them as delivered and stops sending them again.
  pendingUserMessages(): number {
    return this.inbox.size;
  }

  private deliverUserMessages<T extends { id: string }>(messages: T[], taken = false): T[] {
    if (taken && messages.length > 0) this.options.onUserMessagesPending?.(this.inbox.size);
    const socket = this.socket;
    if (messages.length > 0 && socket?.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "task-messages-delivered", ids: messages.map((message) => message.id) }));
      } catch {
        // The extension sends them again after a reconnect; the inbox drops repeats.
      }
    }
    return messages;
  }

  /** The wake wrote these messages into the conversation: they reached the agent. */
  deliverWokenMessages(ids: readonly string[]): void {
    this.deliverUserMessages(this.inbox.takeIds(ids), true);
  }

  /** Whether the agent has yet to take this message. */
  hasUserMessage(id: string): boolean {
    return this.inbox.holds(id);
  }

  /** Shows in the popup whether waking is on and what it did last. */
  showChatWakeStatus(status: ChatWakeStatus): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || !this.peerInfo?.capabilities.includes("chatWakeV2")) return;
    try {
      socket.send(JSON.stringify({ type: "wake-status", status }));
    } catch {
      // The popup shows the next one.
    }
  }

  async finishTask(
    ...args: Parameters<BrowserExecutor["finishTask"]>
  ): ReturnType<BrowserExecutor["finishTask"]> {
    // An older extension would ignore pause and close the task's tabs.
    if (args[0].pause === true && !this.peerInfo?.capabilities.includes("pauseTaskV1")) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED",
        "Personal Chrome extension must support pauseTaskV1 to pause a task. Reload the updated extension.");
    }
    const result = await this.call("finishTask", args[0], args[1]);
    await this.releaseStagedUploads(result.closedTabIds ?? []);
    this.actions.finish(args[0].taskId);
    for (const tabId of [...(result.closedTabIds ?? []), ...(result.releasedTabIds ?? [])]) {
      this.snapshots.discard(tabId);
      this.pixelEvidence.delete(tabId);
      this.coordinateClicks.delete(tabId);
    }
    if (!args[0].taskId) {
      this.snapshots.clear();
      this.pixelEvidence.clear();
      this.coordinateClicks.clear();
    }
    return result;
  }

  async download(...args: Parameters<BrowserExecutor["download"]>): ReturnType<BrowserExecutor["download"]> {
    this.requireGuardedActions();
    const [input, context] = args;
    const guard = input.ref
      ? this.actions.guardClick({ tabId: input.tabId, ref: input.ref,
          ...(input.confirmationId ? { confirmationId: input.confirmationId } : {}) })
      : this.actions.guardPage(input.tabId);
    const runId = randomUUID();
    const result = await this.call("download", { ...input, runId, guard }, context);
    const source = result.path;
    if (!path.isAbsolute(source) || path.basename(path.dirname(source)) !== runId ||
        path.basename(path.dirname(path.dirname(source))).toLowerCase() !== "mcp-v3-staging") {
      throw new AppError("RELAY_PROTOCOL_ERROR", "Chrome returned a download outside its private staging directory.");
    }
    const parent = path.dirname(source);
    const marker = path.dirname(parent);
    const [file, folder, markerFolder] = await Promise.all([
      lstat(source), lstat(parent), lstat(marker),
    ]);
    if (!file.isFile() || file.isSymbolicLink() || file.size > 128 * 1024 * 1024 ||
        !folder.isDirectory() || folder.isSymbolicLink() ||
        !markerFolder.isDirectory() || markerFolder.isSymbolicLink() ||
        (result.sizeBytes !== undefined && result.sizeBytes !== file.size)) {
      throw new AppError("RELAY_PROTOCOL_ERROR", "Chrome staged download did not pass private artifact checks.");
    }
    const raw = path.basename(result.suggestedFilename ?? source);
    const name = raw.replace(/[<>:"\/\\|?*\x00-\x1f]/gu, "_").replace(/[. ]+$/u, "");
    const filename = name && name !== "." && name !== ".." ? name.slice(0, 180) : "download.bin";
    const folderPath = path.join(path.resolve(this.options.stateRoot), "browser", "personal-artifacts", "downloads");
    await mkdir(folderPath, { recursive: true, mode: 0o700 });
    const finalPath = path.join(folderPath, randomUUID() + "-" + filename);
    try {
      await rename(source, finalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyFile(source, finalPath, constants.COPYFILE_EXCL);
      await unlink(source);
    }
    const finalFile = await lstat(finalPath);
    if (!finalFile.isFile() || finalFile.isSymbolicLink() || finalFile.size !== file.size) {
      await rm(finalPath, { force: true });
      throw new AppError("RELAY_PROTOCOL_ERROR", "Downloaded artifact changed during private staging transfer.");
    }
    await chmod(finalPath, 0o600);
    await rm(parent, { recursive: false, force: false }).catch(() => undefined);
    return { tabId: input.tabId, path: finalPath, suggestedFilename: filename, sizeBytes: file.size };
  }

  async upload(...args: Parameters<BrowserExecutor["upload"]>): ReturnType<BrowserExecutor["upload"]> {
    this.requireGuardedActions();
    const [input, context] = args;
    const guard = this.actions.guardUpload(input);
    const root = this.uploadsRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const staged = await mkdtemp(path.join(root, "staged-"));
    let totalBytes = 0;
    const stagedFiles: Array<{ name: string; path: string }> = [];
    let delivered = false;
    try {
      if (input.files.length < 1 || input.files.length > 10) {
        throw new AppError("INVALID_ARGUMENT", "Upload requires 1-10 authorized files.");
      }
      for (const file of input.files) {
        if (!file.name || file.name === "." || file.name === ".." ||
            /[<>:"\/\\|?*\x00-\x1f]/u.test(file.name) || /[. ]$/u.test(file.name) ||
            /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:[.]|$)/iu.test(file.name)) {
          throw new AppError("INVALID_ARGUMENT", "Invalid personal Chrome upload filename.");
        }
        const bytes = file.screenshotPath !== undefined
          ? await this.readUploadableScreenshot(file.name, file.screenshotPath)
          : decodeUploadPayload(file.contentBase64 ?? "");
        if (bytes.length > 6 * 1024 * 1024) {
          throw new AppError("LIMIT_EXCEEDED", "An individual upload exceeds its permitted size.");
        }
        totalBytes += bytes.length;
        if (totalBytes > 60 * 1024 * 1024) {
          throw new AppError("LIMIT_EXCEEDED", "Upload exceeds the maximum aggregate size.");
        }
        const absolutePath = path.join(staged, file.name);
        await writeFile(absolutePath, bytes, { flag: "wx", mode: 0o600 });
        stagedFiles.push({ name: file.name, path: absolutePath });
      }
      const result = await this.call("upload", {
        tabId: input.tabId,
        files: stagedFiles,
        totalBytes,
        ...(input.inputRef ? { inputRef: input.inputRef } : {}),
        ...(input.triggerRef ? { triggerRef: input.triggerRef } : {}),
        ...(input.selector ? { selector: input.selector } : {}),
        ...(input.dropRef ? { dropRef: input.dropRef } : {}),
        guard,
      }, context);
      delivered = true;
      this.retainStagedUpload(input.tabId, staged);
      return result;
    } finally {
      if (!delivered) await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async readUploadableScreenshot(name: string, screenshotPath: string): Promise<Buffer> {
    const capture = this.uploadableScreenshots.get(screenshotPath);
    if (!capture) {
      throw new AppError("INVALID_ARGUMENT",
        "screenshotPath must be a browser_screenshot path captured in this personal Chrome session.");
    }
    const kind = path.extname(screenshotPath).toLowerCase();
    const named = path.extname(name).toLowerCase();
    if (named !== kind && !(kind === ".jpg" && named === ".jpeg")) {
      throw new AppError("INVALID_ARGUMENT", `A screenshot upload name must keep its ${kind} extension.`);
    }
    return capture.bytes;
  }

  private uploadsRoot(): string {
    return path.join(path.resolve(this.options.stateRoot), "browser", "personal-artifacts", "uploads");
  }

  private retainStagedUpload(tabId: string, directory: string): void {
    const timer = setTimeout(() => {
      this.stagedUploads.delete(directory);
      void rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }, STAGED_UPLOAD_RETENTION_MS);
    timer.unref();
    this.stagedUploads.set(directory, { tabId, timer });
  }

  private async releaseStagedUploads(tabIds?: readonly string[]): Promise<void> {
    const released = [...this.stagedUploads].filter(([, entry]) => !tabIds || tabIds.includes(entry.tabId));
    for (const [directory, entry] of released) {
      clearTimeout(entry.timer);
      this.stagedUploads.delete(directory);
    }
    await Promise.all(released.map(([directory]) =>
      rm(directory, { recursive: true, force: true }).catch(() => undefined)));
  }

  async console(...args: Parameters<BrowserExecutor["console"]>): ReturnType<BrowserExecutor["console"]> {
    return this.call("console", args[0], args[1]);
  }

  async networkList(...args: Parameters<BrowserExecutor["networkList"]>): ReturnType<BrowserExecutor["networkList"]> {
    return this.call("networkList", args[0], args[1]);
  }

  async networkInspect(...args: Parameters<BrowserExecutor["networkInspect"]>): ReturnType<BrowserExecutor["networkInspect"]> {
    return this.call("networkInspect", args[0], args[1]);
  }

  // A personal trace is the timeline of what reached Chrome for the tab, with
  // the tab's recording as a WebM aligned to it; a video is that recording.
  traceStart(
    ...args: Parameters<BrowserExecutor["traceStart"]>
  ): ReturnType<BrowserExecutor["traceStart"]> {
    return this.recorder.traceStart(...args);
  }

  traceStop(
    ...args: Parameters<BrowserExecutor["traceStop"]>
  ): ReturnType<BrowserExecutor["traceStop"]> {
    return this.recorder.traceStop(...args);
  }

  videoStart(
    ...args: Parameters<BrowserExecutor["videoStart"]>
  ): ReturnType<BrowserExecutor["videoStart"]> {
    return this.recorder.videoStart(...args);
  }

  videoStop(
    ...args: Parameters<BrowserExecutor["videoStop"]>
  ): ReturnType<BrowserExecutor["videoStop"]> {
    return this.recorder.videoStop(...args);
  }

  async pdf(...args: Parameters<BrowserExecutor["pdf"]>): ReturnType<BrowserExecutor["pdf"]> {
    const [input, context] = args;
    const transport = await this.call("pdf", input, context) as {
      tabId: string; kind: "pdf"; contentBase64?: string; sizeBytes?: number; createdAt: string;
    };
    if (transport.kind !== "pdf" || !transport.contentBase64 ||
        transport.contentBase64.length > 17 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/u.test(transport.contentBase64)) {
      throw new AppError("RELAY_PROTOCOL_ERROR", "Chrome returned an invalid PDF payload.");
    }
    const bytes = Buffer.from(transport.contentBase64, "base64");
    if (bytes.length < 8 || bytes.length > 12 * 1024 * 1024 ||
        bytes.subarray(0, 5).toString("ascii") !== "%PDF-" ||
        bytes.toString("base64") !== transport.contentBase64 ||
        bytes.length !== transport.sizeBytes) {
      throw new AppError("RELAY_PROTOCOL_ERROR", "Chrome PDF failed private artifact integrity checks.");
    }
    if (input.filename && (input.filename.includes("/") || input.filename.includes("\\") ||
        input.filename.includes("..") || /[\r\n\0]/u.test(input.filename))) {
      throw new AppError("INVALID_ARGUMENT", "PDF filename must not contain path separators.");
    }
    const directory = path.join(
      path.resolve(this.options.stateRoot), "browser", "personal-artifacts", "pdfs",
    );
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filename = `${randomUUID()}-${input.filename ?? "page.pdf"}`;
    const absolutePath = path.join(directory, filename);
    await writeFile(absolutePath, bytes, { flag: "wx", mode: 0o600 });
    return { tabId: input.tabId, kind: "pdf", path: absolutePath,
      sizeBytes: bytes.length, createdAt: transport.createdAt };
  }

  async diagnostics(
    ...args: Parameters<BrowserExecutor["diagnostics"]>
  ): ReturnType<BrowserExecutor["diagnostics"]> {
    const [input, context] = args;
    // These reads share a Chrome debugger target: never start both simultaneously.
    const consoleResult = await this.console({
      tabId: input.tabId,
      ...(input.consoleLevel === undefined ? {} : { level: input.consoleLevel }),
      ...(input.clearAfterRead === undefined ? {} : { clear: input.clearAfterRead }),
    }, context);
    const networkResult = await this.networkList({
      tabId: input.tabId,
      ...(input.requestFilter === undefined ? {} : { filter: input.requestFilter }),
      ...(input.includeStaticRequests === undefined ? {} : { includeStatic: input.includeStaticRequests }),
      ...(input.clearAfterRead === undefined ? {} : { clear: input.clearAfterRead }),
    }, context);
    return {
      tabId: input.tabId,
      console: {
        text: consoleResult.text, truncated: consoleResult.truncated,
        collectedAt: consoleResult.collectedAt,
      },
      network: {
        text: networkResult.text, truncated: networkResult.truncated,
        collectedAt: networkResult.collectedAt,
      },
      traceActive: this.recorder.isActive(input.tabId, "trace"),
      videoActive: this.recorder.isActive(input.tabId, "video"),
      collectedAt: new Date().toISOString(),
    };
  }

  private async initialize(): Promise<void> {
    const personalRoot = path.dirname(this.extensionDirectory);
    const tokenPath = path.join(personalRoot, "bridge-token.txt");
    await mkdir(this.extensionDirectory, { recursive: true });
    await sweepStaleStagedUploads(this.uploadsRoot());
    await this.recorder.sweep();
    if (this.options.cloudPolicy) {
      const key = this.options.cloudPolicy.extensionPublicKey;
      const der = Buffer.from(key,"base64");
      if (key !== der.toString("base64") || der.length < 64 || der.length > 4096 ||
          !Buffer.from(createPublicKey({key:der,format:"der",type:"spki"}).export({format:"der",type:"spki"})).equals(der))
        throw new AppError("POLICY_INVALID","Invalid cloud extension public identity.");
      const id = createHash("sha256").update(der).digest("hex").slice(0,32).replace(/[0-9a-f]/gu,c=>String.fromCharCode(97+parseInt(c,16)));
      this.cloudExtensionOrigin = "chrome-extension://" + id;
      this.token = randomBytes(32).toString("base64url");
      await rm(tokenPath,{force:true});
    } else this.token = await readOrCreateToken(tokenPath);
    const blockedPrivateOrigins = await readPrivateSiteOrigins(this.options.stateRoot);
    if (this.options.ownerInputOrigin !== undefined) blockedPrivateOrigins.push(new URL(this.options.ownerInputOrigin).origin);
    const assets = buildPersonalBrowserExtensionAssets(
      this.token,
      this.port,
      blockedPrivateOrigins,
      this.options.cloudPolicy?.extensionPublicKey,
      this.cloudExtensionOrigin?.slice("chrome-extension://".length),
      this.options.cloudPolicy?.publicSubresources===true,
    );
    // Each file is fully written before its same-directory atomic rename.
    // Publish the manifest last: the bridge never requests reload mid-write.
    const files: readonly (readonly [string,string])[] = this.options.cloudPolicy
      ? [["service-worker.js", assets.serviceWorker], ["cloud-network-rules.json", assets.cloudNetworkRules ?? ""], ["manifest.json", assets.manifest]]
      : [["service-worker.js", assets.serviceWorker], ["secret-provision.html", assets.secureChannelHtml],
          ["secret-provision.js", assets.secureChannelScript], ["manifest.json", assets.manifest]];
    if (this.options.cloudPolicy) {
      if (!assets.cloudNetworkRules) throw new AppError("POLICY_INVALID","Cloud network rules missing.");
      await Promise.all(["secret-provision.html","secret-provision.js"].map(name=>rm(path.join(this.extensionDirectory,name),{force:true})));
    }
    for (const [name, content] of files) {
      const target = path.join(this.extensionDirectory, name);
      const temporary = path.join(this.extensionDirectory, "." + name + "." + randomUUID() + ".tmp");
      try {
        await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    await Promise.all([
      rm(path.join(this.extensionDirectory, "browser-status.html"), { force: true }),
      rm(path.join(this.extensionDirectory, "tab-sharing.js"), { force: true }),
      rm(path.join(this.extensionDirectory, "plan-review.html"), { force: true }),
      rm(path.join(this.extensionDirectory, "plan-review.js"), { force: true }),
      rm(path.join(this.extensionDirectory, "task-home.html"), { force: true }),
      rm(path.join(this.extensionDirectory, "task-home.js"), { force: true }),
    ]);
    this.expectedExtensionVersion = PERSONAL_BROWSER_EXTENSION_VERSION;

    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: this.port,
      maxPayload: MAX_PAYLOAD_BYTES,
      perMessageDeflate: false,
      ...(this.options.cloudPolicy ? { verifyClient: ({req}: {req: import("node:http").IncomingMessage}) =>
        this.authorize(req.url,req.headers.origin,req.headers.host) } : {}),
    });
    this.server = server;

    server.on("connection", (socket, request) => {
      if (!this.authorize(request.url,request.headers.origin,request.headers.host)) {
        socket.close(1008, "unauthorized personal browser bridge");
        return;
      }
      const generation = ++this.nextConnectionGeneration;
      let activated = false;
      const handshakeTimeout = setTimeout(() => {
        if (!activated && socket.readyState < WebSocket.CLOSING) {
          socket.close(1008, "personal browser handshake timeout");
        }
      }, HANDSHAKE_TIMEOUT_MS);
      handshakeTimeout.unref();

      socket.on("message", (data, isBinary) => {
        if (isBinary) return;
        const raw = data.toString();
        if (!activated) {
          const peerInfo = parsePersonalBrowserHello(raw, this.options.cloudPolicy !== undefined, this.options.cloudPolicy?.publicSubresources===true);
          if (!peerInfo) {
            clearTimeout(handshakeTimeout);
            // Authenticated extensions with an older protocol or missing capability
            // can still receive the upgrade hint before their 1008 close.
            let offeredVersion: string | undefined;
            try {
              const candidate: unknown = JSON.parse(raw);
              if (isRecord(candidate) && candidate.type === "hello" &&
                  typeof candidate.extensionVersion === "string" &&
                  candidate.extensionVersion.length > 0 && candidate.extensionVersion.length <= 100) {
                offeredVersion = candidate.extensionVersion;
              }
            } catch { /* Invalid handshakes receive only the ordinary 1008. */ }
            if (offeredVersion) this.observedExtensionVersion = offeredVersion;
            if (offeredVersion && offeredVersion !== this.expectedExtensionVersion &&
                this.requestExtensionReload(socket, true)) return;
            socket.close(1008, "incompatible personal browser extension");
            return;
          }
          if (this.options.cloudPolicy && (this.cloudPeerAccepted || peerInfo.extensionVersion !== this.expectedExtensionVersion)) {
            clearTimeout(handshakeTimeout); socket.close(1008,"cloud peer already retired or version mismatched"); return;
          }
          if (this.options.cloudPolicy) this.cloudPeerAccepted=true;
          activated = true;
          clearTimeout(handshakeTimeout);
          const previous = this.socket;
          const previousVersion = this.peerInfo?.extensionVersion;
          const previousObservedVersion = this.observedExtensionVersion;
          const previousGeneration = this.socketGeneration;
          this.socket = socket;
          this.socketGeneration = generation;
          this.peerInfo = peerInfo;
          this.observedExtensionVersion = peerInfo.extensionVersion;
          const updated = peerInfo.extensionVersion === this.expectedExtensionVersion;
          if (updated && previousObservedVersion && previousObservedVersion !== peerInfo.extensionVersion) {
            this.updatedExtensionNeedsSnapshot = true;
          }
          if (updated) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = undefined;
            this.reloadPending = false;
            this.reloadReason = undefined;
            this.reloadAttempts = 0;
            this.lastReloadAt = 0;
          }
          this.actions.clear();
          this.snapshots.clear();
          this.coordinateClicks.clear();
          this.coordinateDrags.clear();
          if (previous && previous !== socket) {
            if (this.options.cloudPolicy) { void this.retireCloudMembers(); this.options.cloudPolicy.failClosed(); }
            this.recorder.disconnect();
            this.rejectPendingForGeneration(
              previousGeneration,
              new AppError(
                "BROWSER_DISCONNECTED",
                updated && previousVersion !== peerInfo.extensionVersion
                  ? "The Chrome extension was updated. Take a fresh browser_snapshot before continuing."
                  : "The MCP V3 personal Chrome extension connection was replaced.",
              ),
            );
            if (previous.readyState < WebSocket.CLOSING) {
              previous.close(4000, "personal browser connection replaced");
            }
          }
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({
              type: "hello-ack",
              protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
            }));
            if (!updated) this.requestExtensionReload(socket);
          }
          this.options.log?.({
            event: "mcp_v3_personal_browser_connected",
            port: this.port,
            generation,
            protocolVersion: peerInfo.protocolVersion,
            extensionVersion: peerInfo.extensionVersion,
            capabilities: peerInfo.capabilities,
          });
          return;
        }
        if (this.socket !== socket || this.socketGeneration !== generation) return;
        this.handleMessage(socket, generation, raw);
      });
      socket.once("close", (code) => {
        clearTimeout(handshakeTimeout);
        const wasActive = this.socket === socket;
        if (wasActive) {
          this.socket = undefined;
          this.socketGeneration = 0;
          this.peerInfo = undefined;
          if (this.options.cloudPolicy) { void this.retireCloudMembers(); this.options.cloudPolicy.failClosed(); }
          this.actions.clear();
          this.snapshots.clear();
          this.coordinateClicks.clear();
          this.coordinateDrags.clear();
          this.recorder.disconnect();
          this.rejectPendingForGeneration(
            generation,
            new AppError(
              "BROWSER_DISCONNECTED",
              this.reloadPending
                ? "The Chrome extension is updating. Reconnect and take a fresh browser_snapshot before continuing."
                : "The MCP V3 personal Chrome extension disconnected.",
            ),
          );
        }
        this.options.log?.({
          event: "mcp_v3_personal_browser_disconnected",
          generation,
          code,
          activated: wasActive,
        });
      });
      socket.on("error", () => undefined);
    });

    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        server.off("listening", onListening);
        server.off("error", onError);
      };
      server.once("listening", onListening);
      server.once("error", onError);
    });

    this.options.log?.({
      event: "mcp_v3_personal_browser_bridge_ready",
      port: this.port,
      extensionDirectory: this.extensionDirectory,
    });
  }



  // Only an authenticated loopback peer receives reload instructions.
  // Back off per installed release; a bad unpacked update must never loop forever.
  private requestExtensionReload(socket: WebSocket, incompatible = false): boolean {
    if (this.closed || socket.readyState !== WebSocket.OPEN ||
        !this.observedExtensionVersion ||
        this.observedExtensionVersion === this.expectedExtensionVersion) return false;

    if (this.reloadAttempts >= EXTENSION_RELOAD_MAX_ATTEMPTS) {
      this.reloadPending = false;
      this.reloadReason = "Automatic reload failed after three attempts; check Chrome extension permissions and reload manually.";
      this.options.log?.({ event: "mcp_v3_chrome_autoreload_exhausted",
        expectedExtensionVersion: this.expectedExtensionVersion, attempts: this.reloadAttempts });
      return false;
    }
    if (this.pending.size > 0) {
      this.reloadPending = true;
      this.reloadReason = "Waiting for browser operations to finish before reloading.";
      if (!incompatible) this.scheduleExtensionReloadCheck(socket, 1_000);
      return false;
    }
    const remaining = EXTENSION_RELOAD_COOLDOWN_MS - (Date.now() - this.lastReloadAt);
    if (this.reloadAttempts > 0 && remaining > 0) {
      if (!incompatible) this.scheduleExtensionReloadCheck(socket, remaining);
      return false;
    }
    this.reloadAttempts += 1;
    this.lastReloadAt = Date.now();
    this.reloadPending = true;
    this.reloadReason = undefined;
    try {
      socket.send(JSON.stringify({
        type: "reload-extension", expectedVersion: this.expectedExtensionVersion,
      }), (error) => {
        if (error) this.reloadReason = "Chrome extension reload request could not be delivered.";
        if (incompatible && socket.readyState < WebSocket.CLOSING) {
          socket.close(1008, "incompatible personal browser extension");
        }
      });
      this.options.log?.({ event: "mcp_v3_chrome_autoreload_requested",
        expectedExtensionVersion: this.expectedExtensionVersion,
        observedExtensionVersion: this.observedExtensionVersion,
        attempt: this.reloadAttempts, incompatible });
      if (!incompatible) this.scheduleExtensionReloadCheck(socket, EXTENSION_RELOAD_COOLDOWN_MS);
      return true;
    } catch {
      this.reloadReason = "Chrome extension reload request failed.";
      return false;
    }
  }

  private scheduleExtensionReloadCheck(socket: WebSocket, delayMs: number): void {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
        this.requestExtensionReload(socket);
      }
    }, Math.max(1, delayMs));
    this.reloadTimer.unref();
  }

  private authorize(requestUrl: string | undefined, origin?: string, host?: string): boolean {
    if (!requestUrl) return false;
    try {
      const url = new URL(requestUrl, `ws://127.0.0.1:${this.port}`);
      if (this.options.cloudPolicy && (origin !== this.cloudExtensionOrigin || host !== `127.0.0.1:${this.port}` ||
          !requestUrl.startsWith("/?") || url.searchParams.size !== 1 || url.searchParams.getAll("token").length !== 1)) return false;
      return url.pathname === "/" && url.searchParams.get("token") === this.token;
    } catch {
      return false;
    }
  }

  private handleMessage(
    socket: WebSocket,
    generation: number,
    raw: string,
  ): void {
    if (Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD_BYTES) return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (this.options.cloudPolicy) {
      if (message.type === "cloud-renew-result") {
        const ack=typeof message.id==="string"?this.cloudRenewalAcks.get(message.id):undefined;
        if(ack){ const expected=ack.message;
          ack.finish(message.approved===true && Object.keys(message).length===Object.keys(expected).length+1 &&
            Object.entries(expected).every(([key,value])=>key==="type" || message[key]===value));
        }
        return;
      }
      if (message.type === "cloud-admit") { void this.admitCloudMember(socket,generation,message); return; }
      if (message.type === "cloud-revoke-result") {
        const ack=typeof message.grantId==="string"?this.cloudRevocationAcks.get(message.grantId):undefined;
        if(ack && ack.generation===generation && ack.id===message.id && ack.tabId===message.tabId && Object.keys(message).length===5)
          ack.finish(message.approved===true);
        return;
      }
      if (message.type === "cloud-retire") {
        const tabId = message.tabId;
        if (Object.keys(message).length!==4 || typeof message.id !== "string" || message.id.length > 64 ||
            typeof message.grantId!=="string" || typeof message.tabId!=="number" || !Number.isSafeInteger(message.tabId)) return;
        const id = message.id;
        const proof=typeof message.grantId==="string"?this.cloudRevocationAcks.get(message.grantId):undefined;
        // The authenticated native close can race the host expiry. It is
        // already the post-readback DNR removal proof for this exact grant.
        if(proof && proof.tabId===message.tabId && proof.generation===generation)proof.finish(true);
        const receipt=typeof message.grantId === "string" ? this.cloudRetired.get(message.grantId) : undefined;
        const retiring = typeof tabId === "number" && this.cloudMembers.get(tabId)?.id === message.grantId
          ? this.retireCloudMember(tabId,false) : receipt && receipt.tabId===tabId && receipt.generation===generation
            ? receipt.result : Promise.resolve(false);
        void retiring.then(approved=>{ if(this.socket===socket && socket.readyState===WebSocket.OPEN)
          socket.send(JSON.stringify({type:"cloud-retire-result",id,approved})); });
        return;
      }
      if (message.type !== "response" && message.type !== "heartbeat" && message.type !== "request-phase") return;
    }
    if (message.type === "heartbeat") {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "heartbeat-ack" }));
      }
      return;
    }
    if (message.type === "reload-extension-status" &&
        (message.state === "deferred" || message.state === "reloading")) {
      this.reloadPending = true;
      this.reloadReason = message.state === "deferred" && typeof message.reason === "string"
        ? message.reason.slice(0, 300)
        : "Chrome extension is updating; take a fresh snapshot after reconnection.";
      return;
    }
    // Older extensions can report a retired Chrome confirmation. Ignore it.
    if (message.type === "one-use-confirmation-result") return;
    if (message.type === "site-approvals") {
      const approvals = parsePersonalSiteApprovals(message);
      if (approvals) this.actions.setSiteApprovals(approvals);
      return;
    }
    if (message.type === "wake-settings" && typeof message.enabled === "boolean") {
      this.options.chatWake?.setEnabled(message.enabled);
      return;
    }
    if (message.type === "wake-event" && message.kind === "handback" && typeof message.tabId === "string" &&
        /^personal:\d{1,12}$/u.test(message.tabId)) {
      this.options.chatWake?.queue({ kind: "handback", tabId: message.tabId,
        ...(typeof message.reason === "string" && message.reason ? { reason: message.reason.slice(0, 200) } : {}) });
      return;
    }
    if (message.type === "task-messages") {
      const { added, addedIds, alreadyDelivered } = this.inbox.accept(message);
      this.deliverUserMessages(alreadyDelivered.map((id) => ({ id })));
      if (added > 0) this.options.onUserMessagesPending?.(this.inbox.size);
      for (const messageId of addedIds) {
        const text = this.inbox.textOf(messageId);
        const taskId = this.inbox.taskIdOf(messageId);
        if (text !== undefined) {
          this.options.chatWake?.queue({ kind: "message", messageId, text, ...(taskId === undefined ? {} : { taskId }) });
        }
      }
      return;
    }
    if (message.type === "recording-frame") {
      // A recording nobody here wants any more (its stop timed out, say) ends in Chrome too.
      if (!this.recorder.acceptFrame(message) && typeof message.recordingId === "string" &&
          /^[0-9a-f-]{36}$/u.test(message.recordingId) && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "recording-cancel", recordingId: message.recordingId }));
      }
      return;
    }
    if (message.type === "recording-ended") {
      this.recorder.ended(message);
      return;
    }
    if (message.type === "request-phase") {
      if (Buffer.byteLength(raw, "utf8") > 512 || typeof message.id !== "string" ||
          typeof message.phase !== "string") return;
      const pending = this.pending.get(message.id);
      if (pending && pending.generation === generation &&
          PERSONAL_OPERATION_PHASES[pending.operation]?.includes(message.phase) &&
          pending.lastPhase !== message.phase) {
        pending.lastPhase = message.phase;
        pending.phaseStartedAt = performance.now();
      }
      return;
    }
    if (message.type !== "response" || typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending || pending.generation !== generation) return;
    if (Buffer.byteLength(raw, "utf8") > 4 * 1024 * 1024 && pending.operation !== "pdf") {
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      pending.abort?.();
      pending.reject(new AppError("RELAY_PROTOCOL_ERROR", "Personal browser returned an oversized payload."));
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    pending.abort?.();
    pending.timing = message.timing;
    pending.responseBytes = Buffer.byteLength(raw, "utf8");

    if (message.ok === true) {
      pending.resolve(message.result);
      return;
    }
    const error = isRecord(message.error) ? message.error : {};
    const code = typeof error.code === "string" && ERROR_CODES.has(error.code)
      ? error.code
      : "INTERNAL_ERROR";
    const text = typeof error.message === "string" && error.message.trim()
      ? error.message.trim()
      : "Personal browser operation failed.";
    pending.reject(new AppError(code as (typeof errorCodes)[number], text));
  }

  private requireGuardedActions(): void {
    if (!this.peerInfo?.capabilities.includes("guardedActionsV1")) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED",
        `The personal Chrome extension ${this.peerInfo?.extensionVersion ?? "unknown"} must be reloaded with guardedActionsV1 before interaction.`);
    }
  }

  private retireCloudMember(tabId: number, notify = true): Promise<boolean> {
    const member = this.cloudMembers.get(tabId);
    if (!member) return Promise.resolve(false);
    this.cloudMembers.delete(tabId);
    this.confirmedCloudMembers.delete(member.id);
    member.disposeLifetime();member.disposeRenewal?.();
    for(const [id,pending] of this.pending)if((pending.cloudTabId===tabId || id===member.requestId) &&
      (notify || !["closeTab","finishTask"].includes(pending.operation))){
      this.pending.delete(id);clearTimeout(pending.timeout);pending.abort?.();
      if(this.socket?.readyState===WebSocket.OPEN)sendCancel(this.socket,id);
      pending.reject(new AppError(isMutatingOperation(pending.operation)?"EXECUTION_OUTCOME_UNKNOWN":"OPERATION_CANCELLED","Cloud member authority was revoked."));
    }
    for(const ack of this.cloudRenewalAcks.values())if(ack.message.grantId===member.id)ack.finish(false);
    member.selectionEnd.abort();
    clearTimeout(member.timer);
    const socket=this.socket;
    let proof:Promise<boolean>=Promise.resolve(!notify);
    let requestId:string|undefined;
    if(notify && socket?.readyState===WebSocket.OPEN && this.socketGeneration===member.generation){
      requestId=randomUUID();
      const id=requestId;
      proof=new Promise<boolean>(resolve=>{
        const finish=(ok:boolean)=>{
          if(this.cloudRevocationAcks.get(member.id)?.finish!==finish)return;
          this.cloudRevocationAcks.delete(member.id);clearTimeout(timer);resolve(ok);
        };
        const timer=setTimeout(()=>finish(false),3000);timer.unref();
        this.cloudRevocationAcks.set(member.id,{id,tabId,generation:member.generation,finish});
      });
    }
    const result=(async()=>{
      try {
        // Proxy release synchronously closes this origin ref and holds the
        // shared public-subresource fallback closed pending native proof.
        await member.release();
        if(requestId && socket?.readyState===WebSocket.OPEN && this.socket===socket)
          socket.send(JSON.stringify({type:"cloud-revoke",id:requestId,tabId,grantId:member.id}));
        if(!await proof)throw Error("Cloud native DNR retirement not confirmed");
        member.confirmRetired();return true;
      } catch {
        this.cloudRevocationAcks.get(member.id)?.finish(false);
        this.options.cloudPolicy?.failClosed();return false;
      }
    })();
    // A native expiry and the proxy expiry may race. The exact grant ID is
    // reconciled against its in-flight retirement, never re-admitted.
    this.cloudRetired.set(member.id,{tabId,generation:member.generation,ownerScope:member.ownerScope,taskId:member.taskId,
      origin:member.origin,memberRevision:member.memberRevision,expiresAtMs:member.expiresAtMs,result});
    if(this.cloudRetired.size>256) this.cloudRetired.delete(this.cloudRetired.keys().next().value!);
    return result;
  }
  private async retireCloudMembers(): Promise<void> {
    await Promise.all([...this.cloudMembers.keys()].map(id=>this.retireCloudMember(id,true)));
  }
  /** Existing host revocation path with independent exact owner/provider proof.
   * An old revision cannot retire a newly refreshed member. A matching
   * already-retired receipt only acknowledges its observed prior result. */
  async retireCloudMemberAuthority(input:NativeCloudMemberRetirement):Promise<boolean> {
    try {
      const tabId=parseCloudNativeTabId(input.nativeTabId);
      if(tabId===null || input.signal.aborted || input.isCurrent()!==true || !this.isCloudReady() ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.authorizationId))return false;
      const current=this.cloudMembers.get(tabId);
      const matches=(m:{generation:number;ownerScope:string;taskId:string;origin:string;memberRevision:number;expiresAtMs:number})=>
        m.generation===this.socketGeneration && m.ownerScope===input.ownerScope && m.taskId===input.taskId &&
        m.origin===input.origin && m.memberRevision===input.memberRevision && m.expiresAtMs===input.expiresAtMs;
      if(current){
        if(current.id!==input.grantId || !matches(current))return false;
        return await this.retireCloudMember(tabId) && !input.signal.aborted && input.isCurrent()===true;
      }
      const prior=this.cloudRetired.get(input.grantId);
      return !!prior && prior.tabId===tabId && matches(prior) && await prior.result && !input.signal.aborted && input.isCurrent()===true;
    }catch{return false;}
  }

  /** Renew only one exact native member after a trusted host has positively
   * reauthorized its current owner/session/task/tab/origin. Retain the same
   * proxy ref, tab and DNR rules; never reconstruct a member on uncertainty. */
  async renewCloudMember(input:NativeCloudMemberRenewal):Promise<NativeCloudViewerSelection|null> {
    const tabId=parseCloudNativeTabId(input.nativeTabId);
    if(tabId===null)return null;
    const member=this.cloudMembers.get(tabId);
    const socket=this.socket;
    const old=member?.expiresAtMs;
    const current=()=>{
      try{return !!member && !!socket && this.isCloudReady() && this.socket===socket &&
        this.cloudMembers.get(tabId)===member && this.confirmedCloudMembers.has(member.id) &&
        member.generation===this.socketGeneration && !member.lifetime.aborted && !member.renewalSignal?.aborted && !input.signal.aborted && input.isCurrent()===true &&
        Date.now()<member.expiresAtMs;}
      catch{return false;}
    };
    for(const [id,until] of this.cloudRenewalIds)if(until<=Date.now())this.cloudRenewalIds.delete(id);
    if(!member?.renew || !current() || this.cloudRenewing.has(tabId) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.authorizationId) ||
        this.cloudRenewalIds.has(input.authorizationId) || this.cloudRenewalIds.size>=4096 ||
        input.grantId!==member.id || input.ownerScope!==member.ownerScope || input.taskId!==member.taskId ||
        input.origin!==member.origin || input.previousExpiresAtMs!==old || !Number.isSafeInteger(input.memberRevision) ||
        input.memberRevision!==member.memberRevision+1 || !Number.isSafeInteger(input.expiresAtMs) ||
        input.expiresAtMs<=member.expiresAtMs || input.expiresAtMs-Date.now()>60_000 ||
        member.expiresAtMs-Date.now()<1000)return null;
    const pendingMember=()=>[...this.pending.values()].some(p=>p.cloudTabId===tabId ||
      (p.operation==="open" && p.cloudRequest?.taskId===member.taskId));
    this.cloudRenewalIds.set(input.authorizationId,Math.max(input.expiresAtMs,Date.now()+120_000));
    this.cloudRenewing.add(tabId);
    let changed=false;
    try {
      // Drain only the selected member before refreshing; new calls for
      // this tab are fenced, sibling operations retain their independent lease.
      while(pendingMember() && current() && member.expiresAtMs-Date.now()>1000)
        await new Promise<void>(resolve=>setTimeout(resolve,25));
      if(pendingMember() || !current() || member.expiresAtMs-Date.now()<1000)return null;
      // A callback error or false after dispatch is uncertain; retire the
      // exact target rather than guessing whether its tunnel expiry changed.
      changed=true;
      if(!await member.renew(input))return null;
      if(!current())return null;
      const request=Object.freeze({type:"cloud-renew",id:input.authorizationId,tabId,grantId:member.id,
        taskId:member.taskId,origin:member.origin,memberRevision:input.memberRevision,
        previousExpiresAtMs:member.expiresAtMs,expiresAtMs:input.expiresAtMs});
      const ack=await new Promise<boolean>(resolve=>{
        const finish=(ok:boolean)=>{
          if(this.cloudRenewalAcks.get(request.id)?.finish!==finish)return;
          this.cloudRenewalAcks.delete(request.id);clearTimeout(timer);input.signal.removeEventListener("abort",abort);
          resolve(ok);
        };
        const abort=()=>finish(false);
        const timer=setTimeout(abort,Math.max(1,Math.min(3000,member.expiresAtMs-Date.now())));
        timer.unref();
        this.cloudRenewalAcks.set(request.id,{message:request,finish});
        input.signal.addEventListener("abort",abort,{once:true});
        if(!current()){finish(false);return;}
        try{socket!.send(JSON.stringify(request));}catch{finish(false);}
      });
      if(!ack || !current())return null;
      const revision=++this.cloudSelectionRevision;
      if(!Number.isSafeInteger(revision))return null;
      const selectionEnd=new AbortController();
      const selection:NativeCloudViewerSelection=Object.freeze({...member.selection,
        selectionRevision:revision,memberRevision:input.memberRevision,expiresAtMs:input.expiresAtMs,ended:selectionEnd.signal});
      const timer=setTimeout(()=>{if(this.cloudMembers.get(tabId)===renewed)void this.retireCloudMember(tabId);},input.expiresAtMs-Date.now());
      timer.unref();
      const onRenewalRevoke=()=>{if(this.cloudMembers.get(tabId)===renewed)void this.retireCloudMember(tabId);};
      const renewed:CloudMember=Object.freeze({...member,memberRevision:input.memberRevision,
        expiresAtMs:input.expiresAtMs,timer,selection,selectionEnd,renewalSignal:input.signal,
        disposeRenewal:()=>input.signal.removeEventListener("abort",onRenewalRevoke)});
      clearTimeout(member.timer);member.disposeRenewal?.();
      this.cloudMembers.set(tabId,renewed);
      input.signal.addEventListener("abort",onRenewalRevoke,{once:true});
      // Same tab and grant; old watch/desktop evidence and authorization
      // cannot inherit the new expiry. The retained watch obtains a new receipt.
      member.selectionEnd.abort();
      if(input.signal.aborted){onRenewalRevoke();return null;}
      changed=false;
      return selection;
    } catch {return null;}
    finally {
      this.cloudRenewing.delete(tabId);
      if(changed && this.cloudMembers.get(tabId)===member)await this.retireCloudMember(tabId);
    }
  }

  private async admitCloudMember(socket: WebSocket, generation: number, message: Record<string,unknown>): Promise<void> {
    const policy=this.options.cloudPolicy;
    const id=message.id, requestId=message.requestId, tabId=message.tabId;
    if (!policy || typeof id!=="string" || id.length>64 || typeof requestId!=="string" ||
        typeof tabId!=="number" || !Number.isSafeInteger(tabId) || tabId<0) return;
    const pending=this.pending.get(requestId), req=pending?.cloudRequest;
    const current=()=>this.socket===socket && this.socketGeneration===generation && socket.readyState===WebSocket.OPEN &&
      this.pending.get(requestId)===pending && req && !req.signal.aborted;
    const reply=(fields:Record<string,unknown>)=>{
      if (this.socket===socket && socket.readyState===WebSocket.OPEN)
        socket.send(JSON.stringify({type:"cloud-admit-result",id,...fields}));
    };
    if (!pending || !req || !current() || pending.generation!==generation || (pending.operation!=="open" && pending.operation!=="navigate") ||
        (pending.operation==="navigate" && req.tabId!==tabId) ||
        pending.cloudAdmitted || this.cloudAdmissionPending || this.cloudMembers.size>=CLOUD_NATIVE_TAB_LIMIT ||
        this.cloudMembers.has(tabId) || message.origin!==req.origin || message.taskId!==req.taskId) {
      reply({approved:false}); return;
    }
    this.cloudAdmissionPending=true;
    pending.cloudAdmitted=true;
    try {
      const grantId=randomUUID();
      const admitted=await policy.admit({tabId,origin:req.origin,taskId:req.taskId,context:req.context,signal:req.signal,grantId,memberRevision:1});
      if (!admitted) { reply({approved:false}); return; }
      if (!(admitted.lifetime instanceof AbortSignal) || typeof admitted.confirmRetired!=="function") {
        try{await admitted.release();}finally{policy.failClosed();}reply({approved:false});return;
      }
      if (!current() || admitted.lifetime.aborted || !Number.isSafeInteger(admitted.expiresAtMs) || admitted.expiresAtMs<=Date.now() || admitted.expiresAtMs-Date.now()>2_147_483_647) {
        // No approved native response has left this process, so no DNR
        // installation was possible for this new grant.
        try { await admitted.release();admitted.confirmRetired(); } catch { policy.failClosed(); }
        reply({approved:false}); return;
      }
      const selectionRevision=++this.cloudSelectionRevision;
      if (!Number.isSafeInteger(selectionRevision)) { await admitted.release();admitted.confirmRetired(); policy.failClosed(); reply({approved:false}); return; }
      const selectionEnd=new AbortController();
      const selection:NativeCloudViewerSelection=Object.freeze({ ownerScope:req.context.ownerScope!,taskId:req.taskId,
        nativeTabId:"personal:"+tabId,viewerTabId:grantId,originSha256:createHash("sha256").update(req.origin).digest("hex"),
        selectionRevision,memberRevision:1,generation,expiresAtMs:admitted.expiresAtMs,ended:selectionEnd.signal });
      const timer=setTimeout(()=>{ if(this.cloudMembers.get(tabId)===member)void this.retireCloudMember(tabId); },admitted.expiresAtMs-Date.now());
      timer.unref();
      const onLifetimeRevoke=()=>{if(this.cloudMembers.get(tabId)?.id===grantId)void this.retireCloudMember(tabId);};
      const member:CloudMember={id:grantId,ownerScope:req.context.ownerScope!,taskId:req.taskId,origin:req.origin,generation,requestId,
        expiresAtMs:admitted.expiresAtMs,memberRevision:1,lifetime:admitted.lifetime,
        disposeLifetime:()=>admitted.lifetime.removeEventListener("abort",onLifetimeRevoke),
        release:()=>admitted.release(),confirmRetired:()=>admitted.confirmRetired(),
        ...(admitted.renew ? {renew:(input:NativeCloudMemberRenewal)=>admitted.renew!(input)} : {}),timer,selection,selectionEnd};
      this.cloudMembers.set(tabId,member);
      admitted.lifetime.addEventListener("abort",onLifetimeRevoke,{once:true});
      if(admitted.lifetime.aborted){await this.retireCloudMember(tabId,false);reply({approved:false});return;}
      reply({approved:true,grantId,memberRevision:1,expiresAtMs:member.expiresAtMs});
    } catch {
      policy.failClosed();
      reply({approved:false});
    } finally { this.cloudAdmissionPending=false; }
  }

  private call<T extends BrowserOperation>(
    operation: T,
    input: unknown,
    context?: OperationContext,
  ): Promise<ReturnType<(typeof browserOperationResultSchemas)[T]["parse"]>> {
    const id = randomUUID();
    const started = performance.now();
    const latency = this.recordLatency({ requestId: context?.latency?.requestId ?? context?.invocationId ?? id,
      ...context?.latency, ...(context?.invocationId ? { invocationId: context.invocationId } : {}), bridgeRequestId: id }, operation);
    let pendingMetrics: PendingCall | undefined;
    const metrics: Record<string, unknown> = {};
    const gatewayStartedAt = context?.latency?.gatewayStartedAt;
    if (typeof gatewayStartedAt === "number" && Number.isFinite(gatewayStartedAt) && gatewayStartedAt <= started) metrics.gatewayBeforeBridgeMs = started - gatewayStartedAt;
    const startedAt = Date.now();
    const traced = operation !== "videoStart" && operation !== "videoStop";
    const fail = (error: Error, outcome: "error" | "cancelled" | "timeout" = "error") => {
      const code = error instanceof AppError && ERROR_CODES.has(error.code) ? error.code : "INTERNAL_ERROR";
      latency.finish(outcome, { ...metrics, responseBytes: pendingMetrics?.responseBytes,
        ...extensionLatencyMetrics(pendingMetrics?.timing), errorCode: code });
      if (pendingMetrics?.lastPhase && pendingMetrics.phaseStartedAt !== undefined &&
          (outcome === "timeout" || outcome === "cancelled" ||
           code === "EXECUTION_OUTCOME_UNKNOWN" || code === "BROWSER_DISCONNECTED" ||
           code === "BROWSER_WORKER_TIMEOUT")) {
        try {
          this.options.log?.({
            event: "mcp_v3_personal_browser_operation_stopped", bridgeRequestId: id,
            operation, generation: pendingMetrics.generation, connected: this.isConnected(),
            phase: pendingMetrics.lastPhase,
            phaseElapsedMs: Math.max(0, Math.round(performance.now() - pendingMetrics.phaseStartedAt)),
            durationMs: Math.max(0, Math.round(performance.now() - started)), errorCode: code,
          });
        } catch { /* Diagnostics must not alter execution. */ }
      }
      if (traced) this.recorder.traceAction(operation, input, startedAt, outcome, code);
      return error;
    };
    const socket = this.socket;
    const generation = this.socketGeneration;
    const peerInfo = this.peerInfo;
    let cloudRequest: PendingCall["cloudRequest"];
    let cloudTabId:number|undefined;
    let cloudAbort: AbortController | undefined;
    if (this.options.cloudPolicy) {
      const viewer=context && this.cloudViewerContext.get(context);
      if (viewer && viewer.current()!==true) return Promise.reject(fail(new AppError("OPERATION_CANCELLED","Cloud viewer authority ended.")));
      if (this.cloudDesktop && !this.cloudDesktop.current()) this.cloudDesktop.close();
      if (this.cloudDesktop && !viewer && !["screenshot","tabs"].includes(operation))
        return Promise.reject(fail(new AppError("ACTION_BLOCKED_BY_POLICY","The owner has exclusive cloud desktop control.")));
      if (!(CLOUD_NATIVE_OPERATIONS as readonly string[]).includes(operation) || !context?.ownerScope || !isRecord(input))
        return Promise.reject(fail(new AppError("BROWSER_CAPABILITY_UNSUPPORTED","Cloud provider denied this operation.")));
      if (operation === "finishTask" && (typeof input.taskId !== "string" || input.pause === true || input.keepOpen === true))
        return Promise.reject(fail(new AppError("INVALID_ARGUMENT","Cloud finish requires the exact task and closes its tabs.")));
      if (operation === "open") {
        const origin=cloudPublicOrigin(input.url);
        if (!origin || typeof input.taskId !== "string") return Promise.reject(fail(new AppError("NAVIGATION_BLOCKED","Cloud open requires a public HTTPS URL and the bound task.")));
        cloudAbort = new AbortController();
        cloudRequest={origin,taskId:input.taskId,context,signal:cloudAbort.signal};
      } else if (typeof input.tabId === "string") {
        const tabId=parseCloudNativeTabId(input.tabId) ?? NaN;
        cloudTabId=tabId;
        if(this.cloudRenewing.has(tabId) && operation!=="closeTab")return Promise.reject(fail(new AppError("ACTION_BLOCKED_BY_POLICY","Cloud member authorization is being refreshed; retry only after confirming current tab state.")));
        const member=this.cloudMembers.get(tabId);
        if (!member || member.generation!==generation || member.ownerScope!==context.ownerScope || member.expiresAtMs<=Date.now())
          return Promise.reject(fail(new AppError("TAB_NOT_OWNED","Cloud tab has no current owner/origin grant.")));
        if (operation==="navigate") {
          const origin=cloudPublicOrigin(input.url);
          if (!origin) return Promise.reject(fail(new AppError("NAVIGATION_BLOCKED","Cloud navigation requires public HTTPS.")));
          if(origin!==member.origin){ cloudAbort=new AbortController(); cloudRequest={origin,taskId:member.taskId,context,signal:cloudAbort.signal,tabId}; }
        }
      }
    }
    if (!socket || socket.readyState !== WebSocket.OPEN || generation === 0 || !peerInfo) {
      return Promise.reject(
        fail(new AppError(
          "BROWSER_WORKER_UNAVAILABLE",
          "Personal browser mode requires the MCP V3 Chrome extension to be loaded and connected.",
        )),
      );
    }
    if (this.updatedExtensionNeedsSnapshot && isRecord(input) && typeof input.tabId === "string" &&
        !["snapshot", "tabs", "closeTab", "finishTask", "videoStop"].includes(operation)) {
      return Promise.reject(fail(new AppError(
        "BROWSER_CONFIRMATION_INVALID",
        "The Chrome extension was updated; take a fresh browser_snapshot before continuing.",
      )));
    }
    if (!peerInfo.capabilities.includes(operation)) {
      return Promise.reject(fail(new AppError(
        "BROWSER_CAPABILITY_UNSUPPORTED",
        `browser_${operation} requires capability ${operation}; personal Chrome extension ${peerInfo.extensionVersion ?? "unknown"} does not offer it.`,
      )));
    }
    if (context?.signal?.aborted) {
      return Promise.reject(
        fail(new AppError("OPERATION_CANCELLED", "Personal browser operation was cancelled."), "cancelled"),
      );
    }

    const timeoutMs = resolveCallTimeoutMs(operation, input, context);
    if (timeoutMs <= 0) {
      return Promise.reject(
        fail(new AppError(
          "BROWSER_WORKER_TIMEOUT",
          `Personal browser operation deadline already expired: ${operation}`,
        ), "timeout"),
      );
    }

    const localDeadline = Date.now() + timeoutMs;
    const upstreamDeadline = Date.parse(context?.deadline?.deadlineAt ?? "");
    const deadlineAt = new Date(Number.isFinite(upstreamDeadline)
      ? Math.min(localDeadline, upstreamDeadline) : localDeadline).toISOString();
    return new Promise((resolve, reject) => {
      const rejectWithTiming = (error: Error, outcome?: "cancelled" | "timeout") => reject(fail(error, outcome));
      const rejectAfterDispatch = (reason: "cancelled" | "timeout") => {
        if (!this.pending.delete(id)) return;
        cloudAbort?.abort();
        for (const [tabId,member] of this.cloudMembers) if(member.requestId===id) void this.retireCloudMember(tabId);
        clearTimeout(timeout);
        pending.abort?.();
        sendCancel(socket, id);
        const diagnostic = pending.lastPhase
          ? ` Last reported phase: ${pending.lastPhase}; Chrome transport ${this.isConnected() ? "connected" : "disconnected"}.`
          : "";
        if (isMutatingOperation(operation)) {
          rejectWithTiming(
            new AppError(
              "EXECUTION_OUTCOME_UNKNOWN",
              `Personal browser mutation outcome is unknown after ${reason}: ${operation}.${diagnostic}`,
            ), reason === "cancelled" ? "cancelled" : "timeout",
          );
          return;
        }
        rejectWithTiming(
          reason === "cancelled"
            ? new AppError("OPERATION_CANCELLED", "Personal browser operation was cancelled.")
            : new AppError(
              "BROWSER_WORKER_TIMEOUT",
              `Personal browser operation timed out: ${operation}`,
            ), reason === "cancelled" ? "cancelled" : "timeout",
        );
      };

      const timeout = setTimeout(
        () => rejectAfterDispatch("timeout"),
        timeoutMs,
      );

      const pending: PendingCall = {
        generation,
        operation,
        timeout,
        ...(cloudRequest ? { cloudRequest } : {}),
        ...(cloudTabId!==undefined ? {cloudTabId} : {}),
        resolve: (value) => {
          try {
            const parsed = operation === "pdf"
              ? browserPdfTransportResultSchema.parse(value)
              : operation === "videoStart" || operation === "videoStop"
                ? personalRecordingTransportSchema.parse(value)
                : browserOperationResultSchemas[operation].parse(value);
            if (cloudRequest) {
              const tab = isRecord(value) && isRecord(value.tab) ? value.tab : null;
              const tabId = parseCloudNativeTabId(tab?.tabId) ?? NaN;
              const member=this.cloudMembers.get(tabId);
              if (!member || member.taskId!==cloudRequest.taskId || member.origin!==cloudRequest.origin ||
                  member.ownerScope!==cloudRequest.context.ownerScope || member.generation!==generation || member.expiresAtMs<=Date.now() ||
                  tab?.taskId!==member.taskId || tab?.ownership!=="mcp" || cloudPublicOrigin(tab?.url)!==member.origin) throw Error("Cloud native tab admission not confirmed");
              this.confirmedCloudMembers.add(member.id);
            }
            latency.finish("success", { ...metrics, responseBytes: pending.responseBytes, ...extensionLatencyMetrics(pending.timing) });
            if (traced) this.recorder.traceAction(operation, input, startedAt, "success");
            resolve(parsed as never);
          } catch {
            cloudAbort?.abort();
            for (const [tabId,member] of this.cloudMembers) if(member.requestId===id) void this.retireCloudMember(tabId);
            rejectWithTiming(
              new AppError(
                "RELAY_PROTOCOL_ERROR",
                `Personal browser returned an invalid result for ${operation}.`,
              ),
            );
          }
        },
        reject: (error) => {
          cloudAbort?.abort();
          for (const [tabId,member] of this.cloudMembers) if(member.requestId===id) void this.retireCloudMember(tabId);
          rejectWithTiming(error);
        },
      };
      pendingMetrics = pending;

      if (context?.signal) {
        const abort = () => rejectAfterDispatch("cancelled");
        context.signal.addEventListener("abort", abort, { once: true });
        pending.abort = () => context.signal?.removeEventListener("abort", abort);
      }

      this.pending.set(id, pending);
      try {
        const viewer=context && this.cloudViewerContext.get(context);
        if (viewer && viewer.current()!==true) throw new AppError("OPERATION_CANCELLED","Cloud viewer authority ended before dispatch.");
        const wire = JSON.stringify({
          type: "request",
          id,
          operation,
          input:viewer?.frameDigest && isRecord(input)?{...input,__cloudViewerFrameDigest:viewer.frameDigest,__cloudViewerEventId:viewer.eventId}:input,
          deadlineAt,
          measureTiming: latency.enabled,
        });
        metrics.requestBytes = Buffer.byteLength(wire, "utf8");
        metrics.dispatchMs = performance.now() - started;
        socket.send(wire);
      } catch (error) {
        this.pending.delete(id);
        cloudAbort?.abort();
        clearTimeout(timeout);
        pending.abort?.();
        rejectWithTiming(
          new AppError("BROWSER_DISCONNECTED", "Failed to dispatch personal browser operation.", {
            cause: error,
          }),
        );
      }
    });
  }

  private rejectPendingForGeneration(generation: number, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.generation !== generation) continue;
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      pending.abort?.();
      pending.reject(error);
    }
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      pending.abort?.();
      pending.reject(error);
    }
  }
}

function decodeUploadPayload(contentBase64: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(contentBase64)) {
    throw new AppError("INVALID_ARGUMENT", "Upload payload is not canonical base64.");
  }
  const bytes = Buffer.from(contentBase64, "base64");
  if (bytes.toString("base64") !== contentBase64) {
    throw new AppError("LIMIT_EXCEEDED", "An individual upload exceeds its permitted size.");
  }
  return bytes;
}

function parsePersonalBrowserHello(raw: string, cloudMode = false, cloudSubresources = false): PersonalBrowserConnectionInfo | undefined {
  if (Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD_BYTES) return undefined;
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(message) || message.type !== "hello") return undefined;
  if (message.protocolVersion !== PERSONAL_BROWSER_PROTOCOL_VERSION) return undefined;
  if (message.browser !== "chrome" || message.profile !== "personal" ||
      (cloudMode ? message.cloudProviderVersion !== 1 || message.cloudDnrReady !== true :
        message.cloudProviderVersion !== undefined || message.cloudDnrReady !== undefined) ||
      (cloudSubresources ? message.cloudSubresourceDnrReady!==true : message.cloudSubresourceDnrReady!==undefined)) return undefined;
  if (typeof message.extensionVersion !== "string" ||
      message.extensionVersion.length < 1 || message.extensionVersion.length > 100) {
    return undefined;
  }
  if (!Array.isArray(message.capabilities) || message.capabilities.length > 64) return undefined;
  const capabilities = message.capabilities.filter(
    (value): value is string => typeof value === "string" && value.length > 0 && value.length <= 64,
  );
  if (capabilities.length !== message.capabilities.length) return undefined;
  const uniqueCapabilities = new Set(capabilities);
  if (uniqueCapabilities.size !== capabilities.length) return undefined;
  // Capability negotiation is additive: an older extension may lack optional
  // operations, and a newer extension may advertise capabilities unknown here.
  // Only the stable core is mandatory; unsupported calls fail individually.
  if (PERSONAL_BROWSER_REQUIRED_CAPABILITIES.some(
    (capability) => !uniqueCapabilities.has(capability),
  )) return undefined;
  return {
    connected: true,
    browser: "chrome",
    profile: "personal",
    protocolVersion: PERSONAL_BROWSER_PROTOCOL_VERSION,
    extensionVersion: message.extensionVersion,
    capabilities: [...capabilities],
  };
}

async function readPrivateSiteOrigins(stateRoot: string): Promise<string[]> {
  const policyPath = path.join(
    path.resolve(stateRoot),
    "browser",
    "private",
    "site-policies.json",
  );
  let raw: string;
  try {
    raw = await readFile(policyPath, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw new AppError(
      "EXECUTION_STATE_INVALID",
      "Unable to read Browser private-site policies for personal mode.",
      { cause: error },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AppError(
      "EXECUTION_STATE_INVALID",
      "Browser private-site policies contain invalid JSON.",
      { cause: error },
    );
  }
  if (!Array.isArray(parsed)) {
    throw new AppError(
      "EXECUTION_STATE_INVALID",
      "Browser private-site policies must be an array.",
    );
  }

  const origins = new Set<string>();
  const addOrigin = (value: unknown) => {
    if (typeof value !== "string") return;
    try {
      origins.add(new URL(value).origin);
    } catch {
      throw new AppError(
        "EXECUTION_STATE_INVALID",
        "Browser private-site policy contains an invalid URL.",
      );
    }
  };
  for (const policy of parsed) {
    if (!isRecord(policy)) {
      throw new AppError(
        "EXECUTION_STATE_INVALID",
        "Browser private-site policy entry must be an object.",
      );
    }
    addOrigin(policy.entryUrl);
    if (Array.isArray(policy.allowedOrigins)) {
      for (const origin of policy.allowedOrigins) addOrigin(origin);
    }
  }
  return [...origins].sort();
}

async function readOrCreateToken(tokenPath: string): Promise<string> {
  const existing = await readFile(tokenPath, "utf8")
    .then((value) => value.trim())
    .catch(() => "");
  if (TOKEN_PATTERN.test(existing)) return existing;
  const token = randomBytes(32).toString("base64url");
  await writeFile(tokenPath, token + "\n", { encoding: "utf8", mode: 0o600 });
  return token;
}

function resolveCallTimeoutMs(
  operation: BrowserOperation,
  input: unknown,
  context?: OperationContext,
): number {
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (operation === "download") timeoutMs = Math.max(timeoutMs, 90_000);
  if (operation === "frameSequence" && isRecord(input) &&
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)) {
    timeoutMs = Math.max(timeoutMs, Math.min(120_000, input.timeoutMs) + 5_000);
  }
  if (operation === "navigatePath" && isRecord(input)) {
    const pathTimeout = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? input.timeoutMs : 60_000;
    timeoutMs = Math.max(timeoutMs, Math.min(120_000, pathTimeout) + 5_000);
  }
  if (operation === "wait" && isRecord(input) &&
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)) {
    timeoutMs = Math.max(timeoutMs, Math.min(120_000, input.timeoutMs) + 5_000);
  }
  if (operation === "sequence" && isRecord(input) && Array.isArray(input.steps)) {
    const waitBudget = input.steps.reduce((total, step) => {
      if (!isRecord(step) || step.action !== "wait") return total;
      const stepTimeout = typeof step.timeoutMs === "number" && Number.isFinite(step.timeoutMs)
        ? Math.max(1, Math.min(120_000, step.timeoutMs))
        : 30_000;
      return total + stepTimeout;
    }, 0);
    timeoutMs = Math.max(timeoutMs, Math.min(125_000, waitBudget + 5_000));
  }
  const deadlineAt = context?.deadline?.deadlineAt;
  if (deadlineAt) {
    const remainingMs = Date.parse(deadlineAt) - Date.now();
    if (Number.isFinite(remainingMs)) timeoutMs = Math.min(timeoutMs, remainingMs);
  }
  return Math.max(0, Math.floor(timeoutMs));
}

// Removes staged uploads left by an earlier companion process once they are
// past retention; younger ones may still back files in an open tab.
async function sweepStaleStagedUploads(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - STAGED_UPLOAD_RETENTION_MS;
  await Promise.all(entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("staged-"))
    .map(async (entry) => {
      const directory = path.join(root, entry.name);
      const info = await stat(directory).catch(() => undefined);
      if (info && info.mtimeMs < cutoff) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }));
}

function parsePersonalSiteApprovals(message: Record<string, unknown>): PersonalSiteApprovals | undefined {
  const { grants, autoSites, permanentScriptOrigins = [], consultationGrants = [] } = message;
  if (!Array.isArray(grants) || grants.length > 500 || !Array.isArray(autoSites) || autoSites.length > 200 ||
      !Array.isArray(permanentScriptOrigins) || permanentScriptOrigins.length > 100 ||
      !Array.isArray(consultationGrants) || consultationGrants.length > 500) return undefined;
  const parsedGrants: PersonalSiteGrant[] = [];
  for (const grant of grants) {
    if (!isRecord(grant) || typeof grant.origin !== "string" || !/^https?:\/\/[^/\s]{1,260}$/u.test(grant.origin) ||
        typeof grant.category !== "string" ||
        !PERSONAL_SITE_APPROVABLE_CATEGORIES.has(grant.category as BrowserConfirmationCategory)) {
      return undefined;
    }
    // Each grant belongs to exactly one task, or to one tab that has none.
    if (grant.taskId !== undefined && grant.tabId === undefined && typeof grant.taskId === "string" &&
        grant.taskId.length >= 1 && grant.taskId.length <= 128) {
      parsedGrants.push({ origin: grant.origin, category: grant.category, taskId: grant.taskId });
    } else if (grant.tabId !== undefined && grant.taskId === undefined && typeof grant.tabId === "string" &&
        /^personal:\d{1,12}$/u.test(grant.tabId)) {
      parsedGrants.push({ origin: grant.origin, category: grant.category, tabId: grant.tabId });
    } else {
      return undefined;
    }
  }
  if (autoSites.some((site) => typeof site !== "string" || !/^[a-z0-9.-]{1,253}$/u.test(site))) return undefined;
  if (permanentScriptOrigins.some((origin) => typeof origin !== "string" ||
      !/^https:\/\/[^/\s]{1,260}$/u.test(origin) || new URL(origin).origin !== origin)) return undefined;
  const parsedConsultations: Array<{ origin: string; tabId: string }> = [];
  for (const grant of consultationGrants) {
    if (!isRecord(grant) || typeof grant.origin !== "string" || !/^https?:\/\/[^/\s]{1,260}$/u.test(grant.origin) ||
        typeof grant.tabId !== "string" || !/^personal:\d{1,12}$/u.test(grant.tabId) ||
        Object.keys(grant).length !== 2) return undefined;
    parsedConsultations.push({ origin: grant.origin, tabId: grant.tabId });
  }
  return { grants: parsedGrants, autoSites: [...autoSites] as string[],
    permanentScriptOrigins: [...permanentScriptOrigins] as string[], consultationGrants: parsedConsultations };
}

function sendCancel(socket: WebSocket, id: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify({ type: "cancel", id }));
  } catch {
    // The original request already has a deterministic terminal result locally.
  }
}

const PERSONAL_MUTATIONS: ReadonlySet<BrowserOperation> = new Set(PERSONAL_BROWSER_MUTATING_OPERATIONS);
const READ_ONLY_FRAME_STEPS: ReadonlySet<string> = new Set(["index", "extract", "assert", "waitFor"]);

// The extension must describe exactly every click and Enter step; anything
// else means the preflight cannot be trusted to bind confirmations.
function parseLegacyFrameTargets(
  input: BrowserFrameSequenceInput,
  steps: ReadonlyArray<{ index: number; action: string; value?: unknown }>,
): PersonalLegacyFrameTarget[] {
  const expected = input.steps.flatMap((step, index) =>
    step.action === "click" || (step.action === "press" && containsBrowserEnterKey(step.key)) ? [index] : []);
  const targets = steps.map((step) => {
    const value = step.value;
    if (!isRecord(value) || typeof value.label !== "string" || value.label.length > 200 ||
        typeof value.role !== "string" || value.role.length < 1 || value.role.length > 200 ||
        typeof value.submitLike !== "boolean" || step.action !== input.steps[step.index]?.action) {
      throw new AppError("RELAY_PROTOCOL_ERROR", "Personal Chrome returned an invalid legacy frame preflight.");
    }
    return { index: step.index, label: value.label, role: value.role,
      submitLike: value.submitLike, ...(value.deferred === true ? { deferred: true } : {}),
      ...(typeof value.formMethod === "string" ? { formMethod: value.formMethod } : {}),
      ...(typeof value.frameUrl === "string" && /^https?:\/\//u.test(value.frameUrl) && value.frameUrl.length <= 2048 ? { frameUrl: value.frameUrl } : {}),
      ...(typeof value.frameTitle === "string" && value.frameTitle.length <= 200 ? { frameTitle: value.frameTitle } : {}),
      ...(typeof value.consultationLabel === "boolean" ? { consultationLabel: value.consultationLabel } : {}),
      ...(typeof value.consultationToken === "number" && Number.isSafeInteger(value.consultationToken) && value.consultationToken > 0 ? { consultationToken: value.consultationToken } : {}),
      ...(typeof value.consultationDocumentId === "string" && value.consultationDocumentId.length <= 128 ? { consultationDocumentId: value.consultationDocumentId } : {}) };
  });
  if (targets.length !== expected.length ||
      targets.some((target, position) => target.index !== expected[position])) {
    throw new AppError("RELAY_PROTOCOL_ERROR", "Personal Chrome preflight did not describe every click/Enter step.");
  }
  return targets;
}

function isMutatingOperation(operation: BrowserOperation): boolean {
  return PERSONAL_MUTATIONS.has(operation);
}

function unsupported(operation: string): AppError {
  return new AppError(
    "BROWSER_CAPABILITY_UNSUPPORTED",
    `${operation} is not supported by personal browser mode.`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
