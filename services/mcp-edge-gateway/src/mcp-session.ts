import { isNativeSignerRotationRequest,handleNativeSignerRotationRequest } from "./control-plane/vm2-launch-authority-protocol.js";
import { DurableObject } from "cloudflare:workers";
import { parseCompanionToEdgeMessage, type CompanionUpdateStatus } from "@mcp-access-stack/edge-protocol/companion-update-attempt";
import { COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, COMPANION_RECEIPT_ORIGIN_SCOPE } from "@mcp-access-stack/edge-protocol/receipt-origin";
import {
  BROWSER_LATENCY_ID_HEADER, browserLatencyOperation, createBrowserLatencyRecorder, latencyId,
  COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL,
  COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
  COMPANION_INTERNAL_RELOCATE_REPOSITORY_TOOL,
  COMPANION_INTERNAL_TAKE_USER_MESSAGES_TOOL,
  COMPANION_INTERNAL_TOOL_PREFIX,
  COMPANION_PROTOCOL_VERSION,
  COMPANION_AUDIT_FEATURE,
  WAKE_EVENTS_CAPABILITY,
  WAKE_EVENTS_FEATURE,
  WAKE_ACK_FEATURE,
  PROGRESS_FEATURE,
  PERSISTENT_PROGRESS_FEATURE,
  UPDATE_WAKE_CAPABILITY,
  UPDATE_WAKE_FEATURE,
  COMPANION_UPDATE_CAPABILITY,
  COMPANION_UPDATE_FEATURE,
  importCredentialServiceKey, signCredentialServiceFrame, verifyCredentialServiceFrame, readCredentialServiceFrame,
  isCredentialTicketId, parseCredentialInputReceipt, parseCredentialStateReceipt, parseAuthenticatedEdgePrincipal,
  type CompanionUpdateRequest,
  type WakeEvent,
  type AuthenticatedEdgePrincipal,
  type CompanionHttpRequestMessage,
  type CompanionPlatform,
  type CompanionWorkspace,
  type ConnectorRuntimeIdentity,
} from "@mcp-access-stack/edge-protocol";
import { encodeNativeBrowserRelayEnvelope, prepareNativeBrowserProviderRequest, runNativeBrowserProvider, type NativeOpenReport,
  type NativeOpenReservation, type NativeOpenStage } from "./control-plane/browser-native-provider.js";
import { createNativeBrowserProviderComposition } from "./control-plane/native-browser-provider-composition.js";
import { isNativeVm2RotationReceiptRequest, serveNativeVm2RotationReceipt,
  isNativeArtifactAcquireRequest, serveNativeArtifactAcquire,isNativeRecoveryMetadataReceiptRequest,serveNativeRecoveryMetadataReceipt } from "./control-plane/native-browser-rotation-receipt.js";
import { NativeBrowserViewerWire, readNativeViewerObservation } from "./control-plane/native-browser-viewer-wire.js";
import { NativeBrowserMemberAuthority, nativeMemberRequestedOrigin, readNativeMemberObservation,
  type NativeMemberActor, type NativeMemberObservation } from "./control-plane/native-browser-member-authority.js";
import { isNativeBrowserTabRef, projectNativeBrowserProviderResult, readNativeBrowserTabRef } from
  "./control-plane/browser-native-provider-tab-ref.js";
import { EdgeAuthenticationError } from "./control-plane/auth.js";
import {
  isCompanionEligibleForUser,
  retireReplacedCompanion,
  selectAvailableCompanionWorkspaceId,
  selectAvailableRuntimeWorkspaceId,
  selectCompanionDevice,
  selectWorkspaceRuntime,
  isOfflineDeviceWorkspace,
} from "./control-plane/companion-routing.js";
import { EdgeAccountStore, type StoredMaterialization, type ReceiptDispatchBinding } from "./control-plane/account-store.js";
import { handleReceiptReader, RECEIPT_READER_PATH, type ReceiptReaderEnv } from "./control-plane/receipt-reader.js";
import { verifyRegisteredReceiptFence, verifyHeldReceiptSources, readRegisteredReceiptSnapshotPage, isReceiptWriterTool, receiptDispatchRpcDigest, type ReceiptAdmissionSources, type ReceiptSnapshotPageRequest } from "./control-plane/receipt-fence-proof.js";
import {
  browserRuntimeAffinityKey,
  readBrowserRuntimeAffinity,
  selectBrowserExecutionRoute,
  type BrowserRuntimeAffinity,
} from "./control-plane/browser-routing.js";
import { EdgeRepositoryControlPlane } from "./control-plane/repository-control-plane.js";
import { mirrorMemoryUpdateResponse, mirrorLegacyActivationResponse, mirrorNativeCheckpointResponse, mirrorMonitorRecoveryPage, markNativeCheckpointDeferred, exportCentralMemoryRecovery, verifyLegacyCutoverRecovery } from "./control-plane/central-memory-recovery.js";
import { mirrorLegacyImportResponse } from "./control-plane/central-memory-legacy-archive.js";
import { findMemoryRepositoryId, memoryContextMessage, appendMemoryContextText, governanceBriefing, repositoryGovernanceBriefing, GOVERNANCE_QUERY, WorkspaceMemoryReads, supportsRepositoryGovernance } from "./control-plane/central-memory-context.js";
import { authorizeCentralMemory } from "./control-plane/central-memory-access.js";
import { DeviceAdminDashboard } from "./control-plane/device-admin-dashboard.js";
import { BROWSER_ONLY_ENROLLMENT_PATH, BrowserOnlyEnrollmentRoute, readBrowserOnlyEnrollmentRoutePolicy,
  type BrowserOnlyEnrollmentRouteEnv } from "./control-plane/browser-only-enrollment-route.js";
import { CloudAuditStore, parseReceiptOriginProbe, receiptOriginRepositoryMatches, type ReceiptOriginEvidence } from "./control-plane/cloud-audit-store.js";
import { CredentialOperationLedger } from "./control-plane/credential-operation-ledger.js";
import { encryptSyntheticQualification } from "./control-plane/synthetic-qualification.js";
import { ProgressPlans, progressSession } from "./control-plane/progress-card.js";
import { CompletionEvents } from "./control-plane/completion-events.js";
import {
  EXPECTED_MCP_CONTRACT_REVISION,
  MCP_CONTRACT_ROLLOUT_STORAGE_KEY,
  isConnectorContractCompatible,
  isMcpContractRevision,
  promoteMcpContractRolloutState,
  prepareMcpContractRolloutState,
  replaceMcpContractCandidateState,
  isMcpContractRolloutState,
  reconcileMcpContractRolloutState,
  rollbackMcpContractRolloutState,
  type McpContractRolloutStateV1,
} from "./contract-compatibility.js";
import { isPreferredConnectorRuntime } from "./connector-handover.js";
import { EdgeOwnerOAuth, type OwnerOAuthStorage } from "./control-plane/owner-oauth.js";
import { gatewayOwnerStorage, takeOwnerTransport } from "./control-plane/gateway-owner-storage.js";
import { bindSessionPilot, requestsObservation, observationDenied } from "./control-plane/vm1-session-pilot.js";
import type { Vm1OwnerTransport } from "./control-plane/vm1-owner-transport.js";
import {
  BrowserLiveViewer,
  type BrowserViewerScope,
} from "./control-plane/browser-live-viewer.js";
import {
  addBrowserViewerLinks,
  type BrowserViewerSource,
} from "./control-plane/browser-viewer-links.js";
import {
  createAgentUnavailableMcpResponse,
  getMcpResponseDiagnostic,
  isDedicatedBrowserOnlyReadResponse,
  type EdgeMcpCatalog,
} from "./control-plane/mcp-control-plane.js";
import { browserVm2TabRef } from "../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { browserVm2OpenOperationOf } from "../../../packages/mcp-core/src/browser-only-mcp-close-contract.js";
import {
  persistMcpCatalogSnapshot,
  readMcpCatalogSnapshot,
} from "./control-plane/active-catalog.js";
import {
  ConnectorTelemetryStore,
  type ConnectorTelemetryEvent,
  type EdgeRuntimeTelemetryV1,
} from "./connector-telemetry.js";
import {
  appendSessionDiagnostic,
  classifySessionDiagnostic,
  readSessionDiagnostics,
  shouldPersistSessionDiagnostic,
} from "./control-plane/session-diagnostics.js";
import {
  EDGE_BUILD_MCP_CATALOG,
  EdgeControlPlaneConfigurationError,
  createEdgeControlPlaneRuntime,
  readBrowserOnlyEnrollmentSlotPolicy,
  readBrowserOnlySlotAdminSettings,
  readBrowserOnlySlotAuthorityObservation,
  readBrowserOnlySlotAuthorityRecord,
  type EdgeControlPlaneEnv,
  type EdgeControlPlaneRuntime,
} from "./control-plane/runtime.js";
import {
  EDGE_PROTOCOL_VERSION,
  EDGE_RELAY_TIMEOUT_MS,
  MAX_EDGE_REQUEST_BODY_BYTES,
  MAX_EDGE_RESPONSE_BODY_BYTES,
  collectAllowedRequestHeaders,
  collectAllowedResponseHeaders,
  isAllowedEdgeRequest,
  jsonResponse,
  parseConnectorToEdgeMessage,
  resolveConnectorProtocol,
  browserOnlyConnectorUnavailable,
  classifyConnectorIngress,
  utf8ByteLength,
  type EdgeHttpCancelMessage,
  type EdgeHttpRequestMessage,
} from "./protocol.js";

import { BrowserOnlyConnectorLane, hasReservedBrowserOnlyNativeTab, type BrowserOnlyHostLaunchPort, type BrowserOnlyNativeProviderPort } from
  "./control-plane/browser-only-connector.js";
import { BrowserOnlyLaunchRelay, isBrowserOnlyLaunchRelayRequest } from "./control-plane/browser-only-launch-relay.js";
import { signVm2LaunchThroughBinding } from "./control-plane/browser-only-launch-orchestration.js";
import { handleVm2LaunchAuthorityRequest, isVm2LaunchAuthorityRequest, handleVm2OffInstallAuthorityRequest,
  isVm2OffInstallAuthorityRequest, isVm2OffAcquireAuthorityRequest, handleVm2OffAcquireAuthorityRequest,
  isVm2OffPrepareAuthorityRequest, handleVm2OffPrepareAuthorityRequest,
  isVm2RecoveryLaunchAuthorityRequest,handleVm2RecoveryLaunchAuthorityRequest,
  isVm2RecoverySignerPlacementRequest,handleVm2RecoverySignerPlacementRequest } from
  "./control-plane/vm2-launch-authority-protocol.js";
import { BrowserOnlyReadOnlyViewer } from "./control-plane/browser-only-read-only-viewer.js";
import { createNativeBrowserViewerEdge, type NativeBrowserViewerEdgePorts } from "./control-plane/native-browser-viewer-edge.js";
import { selectsNativeBrowserViewer } from "./control-plane/native-browser-viewer-wire.js";
import { createBrowserOnlyDesktopComposition } from "./control-plane/browser-only-desktop-composition.js";
import { BROWSER_ONLY_DESKTOP_SETUP_PATH, readBrowserOnlyDesktopSocketScope } from "./control-plane/browser-only-desktop-route.js";
import { acceptsBrowserOnlyDesktopSetup, readBrowserOnlyDesktopOrigin, readBrowserOnlyDesktopSetupSlot } from
  "./control-plane/browser-only-desktop-setup-page.js";
import { issueBrowserOnlyChallengeFromRequest } from "./control-plane/browser-only-challenge-request.js";
import {
  authorizeBrowserOnlyWire, classifyBrowserOnlyWire, createDeploymentBrowserOnlyIngress, readBrowserOnlyChallengeWireProof,
  type BrowserOnlyProtectedWireGate,
} from "./control-plane/browser-only-wire.js";
import { createBrowserOnlyAttachDiagnostic } from "./control-plane/browser-only-attach-diagnostic.js";

const EDGE_CONNECTOR_RECONNECT_GRACE_MS = 3_000;
const EDGE_CONNECTOR_RECONNECT_POLL_MS = 50;
const PRIMARY_RUNTIME_ID_STORAGE_KEY = "runtime:primary-id:v1";
const NATIVE_CREDENTIAL_KEY = "credential-qualification:native:v1";
const CREDENTIAL_WORKSPACE = "mcp-access-stack-local-e3b4a051";
type NativeCredentialBinding = {
  operationId: string; ownerUserId: string; deviceId: string; wrappingKey: string;
};
type NativeCredentialKey = NativeCredentialBinding & (
  { state: "reserved" | "dispatched"; unwrapKey: JsonWebKey } |
  { state: "provisioned" | "active"; hmac: string; wrappedKey: string }
);
function validNativeCredentialKey(value: unknown): value is NativeCredentialKey {
  if (!isRecord(value) || !isCredentialTicketId(value.operationId) ||
      typeof value.ownerUserId !== "string" ||
      !/^usr_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.ownerUserId) ||
      typeof value.deviceId !== "string" || !value.deviceId ||
      typeof value.wrappingKey !== "string" || !/^[A-Za-z0-9+/]{563}=$/u.test(value.wrappingKey)) return false;
  if (value.state === "reserved" || value.state === "dispatched")
    return Object.keys(value).sort().join(",") === "deviceId,operationId,ownerUserId,state,unwrapKey,wrappingKey" &&
      isRecord(value.unwrapKey) && value.unwrapKey.kty === "RSA" && typeof value.unwrapKey.d === "string";
  return (value.state === "provisioned" || value.state === "active") &&
    Object.keys(value).sort().join(",") === "deviceId,hmac,operationId,ownerUserId,state,wrappedKey,wrappingKey" &&
    typeof value.hmac === "string" && /^[0-9a-f]{64}$/u.test(value.hmac) &&
    typeof value.wrappedKey === "string" && /^[A-Za-z0-9+/]{512}$/u.test(value.wrappedKey);
}

export type EdgeGatewayEnv = EdgeControlPlaneEnv & ReceiptReaderEnv & BrowserOnlyEnrollmentRouteEnv & {
  MCP_SESSION: DurableObjectNamespace<McpSession>;
  MCP_EDGE_ENABLED?: string;
  // Both are trusted deployment settings. Neither is a view permission.
  MCP_BROWSER_ONLY_WATCH_ENABLED?: string;
  MCP_BROWSER_ONLY_WATCH_PROFILE_ID?: string;
  // All are separate protected deployment bindings. Unconfigured means no host launch.
  MCP_VM2_HOST_LAUNCH_POLICY?: string;
  MCP_VM2_OFF_INSTALL_AUTOMATION_ENABLED?: string;
  MCP_VM2_NATIVE_ARTIFACT_ACQUIRE_ENABLED?: string;
  MCP_VM2_LAUNCH_RELAY_ENABLED?: string;
  MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256?: string;
  MCP_VM2_LAUNCH_SIGNER?: Fetcher;
  MCP_VM2_LAUNCH_SIGNER_TOKEN?: string;
  MCP_VM2_NATIVE_RECOVERY_ENABLED?: string;
  MCP_VM2_LAUNCH_AUTHORITY_TOKEN?: string;
  // Remains off until the isolated synthetic consumer is qualified.
  MCP_CREDENTIAL_HANDOFF_ENABLED?: string;
  // Native mode is mutually exclusive with the legacy environment secret.
  // The key lives only in this DO and the independently enrolled root host.
  MCP_CREDENTIAL_NATIVE_ENROLLMENT_ENABLED?: string;
  // Dedicated secret shared only with the isolated qualification service.
  MCP_CREDENTIAL_QUALIFICATION_HMAC?: string;
  MCP_CONNECTOR_TOKEN?: string;
  MCP_CONTRACT_PREPARE_TOKEN?: string;
};

const RECEIPT_CONNECTION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
type ConnectorAttachment = {
  role: "connector";
  ready: boolean;
  protocolVersion: number;
  connectionGeneration?: number;
  receiptConnectionId?: string;
  contractCompatible?: boolean;
  disconnectRecorded?: boolean;
  runtime?: ConnectorRuntimeIdentity;
  /** It asked companions to install an update, so it takes their answers. */
  companionUpdates?: boolean;
};

// A take is a quick local read; a slow companion must not hold up the answer.
const USER_MESSAGES_TAKE_TIMEOUT_MS = 2_000;

type CompanionAttachment = {
  role: "companion";
  ready: boolean;
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  userId: string;
  receiptConnectionId?: string;
  deviceId?: string;
  displayName?: string;
  platform?: CompanionPlatform;
  capabilities?: string[];
  workspaces?: CompanionWorkspace[];
  // Popup messages the companion holds for the agent (userMessagesV1).
  pendingUserMessages?: number;
};

type ViewerObservation = NonNullable<ReturnType<typeof readNativeViewerObservation>>;
type NativeMemberCapture = Readonly<{ expected: Readonly<{ taskId: string; nativeTabId?: string; origin: string }>;
  complete(member: NativeMemberObservation, viewer?: ViewerObservation): void }>;
type NativeProviderRelayMetadata = Readonly<{ internalSessionId: string; memberCapture?: NativeMemberCapture }>;
type PendingRelay = {
  resolve: (response: Response) => void;
  timeout: ReturnType<typeof setTimeout>;
  releaseAbort: () => void;
  observeResponseBytes?: (bytes: number) => void;
  receiptDispatch?: true;
  nativeBrowserRpcId?: string | number;
  nativeMemberCapture?: NativeMemberCapture;
  nativeMemberObserved?: NativeMemberObservation;
  nativeViewerObserved?: ViewerObservation;
  unavailableResponse?: (() => Response) | undefined;
  connector: WebSocket;
};

export class McpSession extends DurableObject<EdgeGatewayEnv> {
  readonly #browserOnlyLane: BrowserOnlyConnectorLane | undefined;
  readonly #vm2LaunchRelay: BrowserOnlyLaunchRelay;
  readonly #nativeBrowserMembers: NativeBrowserMemberAuthority;
  readonly #nativeViewerWire: NativeBrowserViewerWire;
  readonly #pendingNativeMemberAcks = new Map<string, Readonly<{ socket: WebSocket; complete: Promise<void>; expires: number }>>();
  readonly #wakeFailedRecoveryObservation:ReturnType<typeof createNativeBrowserProviderComposition>["wakeFailedRecoveryObservation"]|undefined;
  readonly #readRecoveryContext:ReturnType<typeof createNativeBrowserProviderComposition>["readRecoveryContext"]|undefined;
  readonly #readRecoverySignerPlacement:ReturnType<typeof createNativeBrowserProviderComposition>["readRecoverySignerPlacement"]|undefined;
  readonly #readNativeSignerRotation: ReturnType<typeof createNativeBrowserProviderComposition>["readSignerRotation"] | undefined;
  readonly #readRecoveryMetadataOnce: ReturnType<typeof createNativeBrowserProviderComposition>["readRecoveryMetadataOnce"] | undefined;
  readonly #readNativeRotationOnce: ReturnType<typeof createNativeBrowserProviderComposition>["readRotationOnce"] | undefined;
  readonly #readReservedNativeOffInstall: ReturnType<typeof createNativeBrowserProviderComposition>["readReservedOffInstall"] | undefined;
  readonly #readNativeAcquireOnce: ReturnType<typeof createNativeBrowserProviderComposition>["readNativeAcquireOnce"] | undefined;
  readonly #readReservedNativeOffAcquire: ReturnType<typeof createNativeBrowserProviderComposition>["readReservedOffAcquire"] | undefined;
  readonly #readReservedNativeOffPrepare: ReturnType<typeof createNativeBrowserProviderComposition>["readReservedOffPrepare"] | undefined;
  readonly #wakeVerifiedNativeMaintenance: ReturnType<typeof createNativeBrowserProviderComposition>["wakeVerifiedNativeMaintenance"] | undefined;
  #nativeBrowserViewerEdge: { ports: NativeBrowserViewerEdgePorts; lane: ReturnType<typeof createNativeBrowserViewerEdge> } | undefined;
  #browserOnlyWatch: { origin: string; lane: BrowserOnlyConnectorLane | ReturnType<typeof createNativeBrowserViewerEdge>; viewer: BrowserOnlyReadOnlyViewer } | undefined;
  #browserOnlyDesktop: ReturnType<typeof createBrowserOnlyDesktopComposition> | undefined;
  #browserOnlyDesktopViewer: BrowserOnlyReadOnlyViewer | undefined;
  readonly #browserOnlyWireGate: BrowserOnlyProtectedWireGate | undefined;
  readonly #canIssueNativeBrowserChallenge: (() => boolean) | undefined;
  readonly #nativePeerTrace: ReturnType<typeof createNativeBrowserProviderComposition>["peerTrace"] | undefined;
  private readonly requestEntries = new WeakMap<Request, number>();
  private readonly recordLatency = createBrowserLatencyRecorder(e => console.log(JSON.stringify(e)), "relay");
  private readonly pending = new Map<string, PendingRelay>();
  private readonly connectorTelemetry: ConnectorTelemetryStore;
  readonly #ownerStorage: OwnerOAuthStorage;
  readonly #sessionPilot: ReturnType<typeof bindSessionPilot>;
  readonly #ownerTransport: Vm1OwnerTransport | undefined;
  private readonly accountStore: EdgeAccountStore;
  private readonly repositoryControlPlane: EdgeRepositoryControlPlane;
  private readonly progressPlans: ProgressPlans;
  private readonly workspaceMemoryReads = new WorkspaceMemoryReads();
  private readonly completionEvents: CompletionEvents;
  private readonly genericReleaseCalls = new WeakSet<object>();
  private contractRolloutState!: McpContractRolloutStateV1;
  private hasPersistedContractRolloutState = false;
  private activeMcpCatalog: EdgeMcpCatalog | null = null;
  private controlRuntime: EdgeControlPlaneRuntime | undefined;
  private primaryWorkspaceIds: Set<string> | null = null;
  private contractReadbackRequired = false;
  private contractReadback: Promise<void> | undefined;

  constructor(
    ctx: DurableObjectState, private readonly edgeEnv: EdgeGatewayEnv,
    browserOnlyLane?: BrowserOnlyConnectorLane, browserOnlyWireGate?: BrowserOnlyProtectedWireGate,
    nativeBrowserProvider?: BrowserOnlyNativeProviderPort,
  ) {
    super(ctx, edgeEnv);
    // Pin both identity writers once, including after a lazy runtime rebuild.
    const bound = takeOwnerTransport(this.ctx.storage);
    this.#ownerTransport = bound?.transport;
    this.#sessionPilot = bound ? undefined : bindSessionPilot(this.ctx, edgeEnv);
    this.#ownerStorage = bound?.storage ?? this.#sessionPilot?.storage ?? gatewayOwnerStorage(this.ctx.storage);
    // Default remains OFF without the exact protected deployment binding.
    // Config only selects the lane: the durable receipt and possession proof
    // are independently required before openPair.
    const deployment = browserOnlyLane || browserOnlyWireGate ? null
      : createDeploymentBrowserOnlyIngress(edgeEnv, { stage: "durable-object", storage: this.ctx.storage });
    const gate = browserOnlyWireGate ?? deployment?.gate;
    let native: ReturnType<typeof createNativeBrowserProviderComposition> | undefined;
    const relay = new BrowserOnlyLaunchRelay(this.ctx.storage, edgeEnv, (intent, sha, tx) =>
      this.#browserOnlyLane?.authorizeVm2LaunchClaim(intent, sha, tx) ?? Promise.resolve(false),
      (query, tx, phase?: "settled" | "preinstall") => native?.authorizeReleaseObservation(query, tx, phase) ?? Promise.resolve(false),
      (work,tx,step) => native?.authorizeOffInstallRelay(work,tx,step) ?? Promise.resolve(false),
      (tx,plan,digest,step,result) => native?.authorizeAcquireRelay(tx,plan,digest,step,result) ?? Promise.resolve(false));
    this.#vm2LaunchRelay = relay;
    native = deployment ? createNativeBrowserProviderComposition(this.ctx.storage, edgeEnv, relay,
      () => {
        const revision = this.activeMcpCatalog?.catalogMetadata.contractRevision;
        return typeof revision === "string" ? revision : null;
      },()=>this.#browserOnlyLane?.isNativeProviderQuiescent()===true) : undefined;
    this.#readRecoveryContext=native?.readRecoveryContext;
    this.#wakeFailedRecoveryObservation=native?.wakeFailedRecoveryObservation;
    this.#readRecoverySignerPlacement=native?.readRecoverySignerPlacement;
    this.#readRecoveryMetadataOnce = native?.readRecoveryMetadataOnce;
    this.#readNativeRotationOnce = native?.readRotationOnce;
    this.#readNativeSignerRotation=native?.readSignerRotation;
    this.#readReservedNativeOffInstall = native?.readReservedOffInstall;
    this.#readNativeAcquireOnce = native?.readNativeAcquireOnce;
    this.#readReservedNativeOffAcquire = native?.readReservedOffAcquire;
    this.#readReservedNativeOffPrepare = native?.readReservedOffPrepare;
    this.#wakeVerifiedNativeMaintenance = native?.wakeVerifiedNativeMaintenance;
    this.#canIssueNativeBrowserChallenge = native?.canIssueNative;
    this.#nativePeerTrace = native?.peerTrace;
    const provider = nativeBrowserProvider ?? native?.port;
    const selectedLane = browserOnlyLane ?? (gate === undefined ? undefined :
      new BrowserOnlyConnectorLane(this.ctx.storage, edgeEnv, {
        readProof: () => null, // Only the protected, existing wire carrier is allowed.
        ...(deployment ? { readPolicy: deployment.readPolicy } : {}),
        ...(deployment && provider ? { nativeProvider: provider } : {}),
        ...(deployment && edgeEnv.MCP_VM2_LAUNCH_RELAY_ENABLED === "true" && edgeEnv.MCP_VM2_LAUNCH_SIGNER ? {
          hostLaunch: {
            policy: () => {
              const raw = edgeEnv.MCP_VM2_HOST_LAUNCH_POLICY;
              if (edgeEnv.MCP_VM2_LAUNCH_RELAY_ENABLED !== "true" || !raw || raw.length > 8192) return null;
              try { return JSON.parse(raw) as unknown; } catch { return null; }
            },
            profileId: () => edgeEnv.MCP_BROWSER_ONLY_WATCH_PROFILE_ID,
            inspectOff: (selector, signal) => relay.inspectOff(selector, signal),
            sign: (prepared, signal) => signVm2LaunchThroughBinding(edgeEnv.MCP_VM2_LAUNCH_SIGNER,
              edgeEnv.MCP_VM2_LAUNCH_SIGNER_TOKEN, prepared, signal),
            submit: (intent, signature, signal) => relay.submitLaunch({ intent, signature }, signal),
          } satisfies BrowserOnlyHostLaunchPort,
        } : {}),
        openPair() {
          const pair = new WebSocketPair();
          return { socket: pair[1], response: new Response(null, { status: 101, webSocket: pair[0] }) };
        },
      }));
    this.#browserOnlyLane = selectedLane?.ownsAuthority(this.ctx.storage, edgeEnv) ? selectedLane : undefined;
    this.#browserOnlyWireGate = this.#browserOnlyLane ? gate : undefined;
    this.#nativeBrowserMembers = new NativeBrowserMemberAuthority(this.ctx.storage, {
      peer: socket => this.#browserOnlyLane?.nativeMemberPeer(socket) ?? null,
      current: (tx, socket) => this.#browserOnlyLane?.readCurrentNativeMemberPeer(tx, socket) ?? Promise.resolve(false),
      checkAffinity: async (tx, row) => {
        const ref = await readNativeBrowserTabRef(tx, row.ownerUserId, row.alias);
        return ref?.runtimeId === row.runtimeId && ref.browserEpoch === row.browserEpoch &&
          ref.taskId === row.member.taskId && ref.nativeTabId === row.member.nativeTabId;
      },
    });
    this.#nativeViewerWire = new NativeBrowserViewerWire(this.ctx.storage, edgeEnv,
      () => this.#browserOnlyLane, this.#nativeBrowserMembers);
    this.connectorTelemetry = new ConnectorTelemetryStore(this.ctx.storage);
    this.accountStore = new EdgeAccountStore(this.#ownerStorage);
    this.progressPlans = new ProgressPlans(this.ctx.storage);
    this.completionEvents = new CompletionEvents(this.ctx.storage);
    this.repositoryControlPlane = new EdgeRepositoryControlPlane(this.accountStore, {
      isDeviceOnline: (deviceId) => this.isCompanionDeviceOnline(deviceId),
      isDeviceWorkspaceOnline: (userId, deviceId, workspaceId) =>
        this.getReadyCompanionsForUser(userId, deviceId).some(({ attachment }) =>
          attachment.workspaces?.some((workspace) => workspace.workspaceId === workspaceId)),
      isRemoteRuntimeOnline: () => this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== null,
      disconnectDevice: (deviceId) => this.disconnectCompanionDevice(deviceId),
    });
    this.ctx.blockConcurrencyWhile(async () => {
      // Cold starts (including GET /health) must never prepare a contract or
      // rewrite a catalog. Persisted rollout state changes only in authorized
      // CAS mutations, not as a side effect of observing a Durable Object.
      const current = await this.ctx.storage.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
      this.hasPersistedContractRolloutState = isMcpContractRolloutState(current);
      this.contractRolloutState = this.hasPersistedContractRolloutState
        ? current as McpContractRolloutStateV1
        : { version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION };
      this.activeMcpCatalog = await readMcpCatalogSnapshot(
        this.ctx.storage,
        this.contractRolloutState.activeContractRevision,
      );
      if (!this.activeMcpCatalog &&
          this.contractRolloutState.activeContractRevision === EXPECTED_MCP_CONTRACT_REVISION) {
        // In-memory fallback for first boot; never claim it is persisted.
        this.activeMcpCatalog = EDGE_BUILD_MCP_CATALOG;
      }
    });
  }

  async getStatus(): Promise<{
    controlPlaneReady: boolean;
    executionPlaneReady: boolean;
    connectorReady: boolean;
    contractCompatible: boolean;
    activeContractRevision: string;
    candidateContractRevision?: string;
    candidateEpoch?: string;
    candidateConnectorReady: boolean;
    candidateRuntime?: ConnectorRuntimeIdentity;
    runtimeTelemetry?: EdgeRuntimeTelemetryV1;
  }> {
    if (this.contractReadbackRequired) {
      await this.recoverContractReadback();
      if (this.contractReadbackRequired) {
        return {
          controlPlaneReady: false, executionPlaneReady: false, connectorReady: false,
          contractCompatible: false, candidateConnectorReady: false,
          activeContractRevision: this.contractRolloutState.activeContractRevision,
        };
      }
    }
    const executionConnector = this.getPreferredExecutionReadyConnector();
    const candidateConnector = this.contractRolloutState.candidateContractRevision === undefined
      ? null
      : this.getReadyConnectorForContractRevision(this.contractRolloutState.candidateContractRevision);
    const candidateRuntime = candidateConnector
      ? this.readConnectorAttachment(candidateConnector)?.runtime
      : undefined;
    const connector = executionConnector ?? this.getPreferredReadyConnector();
    const connectorReady = connector !== null;
    const attachment = connector ? this.readConnectorAttachment(connector) : null;
    const contractCompatible = attachment?.contractCompatible === true;
    let controlPlaneReady = false;
    try {
      if (!this.hasPersistedContractRolloutState) {
        throw new EdgeControlPlaneConfigurationError("Persisted contract rollout state is unavailable.");
      }
      const runtime = this.getControlRuntime();
      controlPlaneReady = runtime.oauth instanceof EdgeOwnerOAuth
        ? await runtime.oauth.isConfigured()
        : true;
    } catch (error) {
      if (!(error instanceof EdgeControlPlaneConfigurationError)) throw error;
    }
    const runtimeTelemetry = await this.connectorTelemetry.read();
    const selectedRuntime = attachment?.runtime;
    const epoch = await this.candidateEpoch();
    return {
      ...(epoch === undefined ? {} : { candidateEpoch: epoch }),
      controlPlaneReady,
      executionPlaneReady: controlPlaneReady && executionConnector !== null,
      connectorReady,
      contractCompatible,
      activeContractRevision: this.contractRolloutState.activeContractRevision,
      ...(this.contractRolloutState.candidateContractRevision === undefined
        ? {}
        : { candidateContractRevision: this.contractRolloutState.candidateContractRevision }),
      candidateConnectorReady: candidateConnector !== null,
      ...(candidateRuntime === undefined ? {} : { candidateRuntime }),
      runtimeTelemetry: selectedRuntime === undefined
        ? runtimeTelemetry
        : {
            ...runtimeTelemetry,
            connectorInstanceId: selectedRuntime.connectorInstanceId,
            connectionGeneration: selectedRuntime.connectionGeneration,
            processStartedAt: selectedRuntime.processStartedAt,
            catalogContractRevision: selectedRuntime.catalogContractRevision,
            toolSetRevision: selectedRuntime.toolSetRevision,
            toolCount: selectedRuntime.toolCount,
            serverVersion: selectedRuntime.serverVersion,
            nodePid: selectedRuntime.nodePid,
            hostPid: selectedRuntime.hostPid,
          },
    };
  }

  async inspectContractRollout(): Promise<string> {
    // Re-read the authority: an in-memory bootstrap fallback is never proof of
    // persisted state. This endpoint is intentionally bounded and read-only.
    try {
      const current = await this.ctx.storage.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
      if (!isMcpContractRolloutState(current)) {
        return JSON.stringify({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
      }
      const candidate = current.candidateContractRevision;
      const preparedAt = current.preparedAt;
      return JSON.stringify({
        status: 200,
        body: {
          activeContractRevision: current.activeContractRevision,
          ...(candidate === undefined ? {} : {
            candidateContractRevision: candidate,
          }),
          candidateConnectorReady: candidate !== undefined &&
            this.getReadyConnectorForContractRevision(candidate) !== null,
          ...(typeof preparedAt === "string" &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(preparedAt) &&
            !Number.isNaN(Date.parse(preparedAt))
            ? { preparedAt } : {}),
        },
      });
    } catch {
      return JSON.stringify({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
    }
  }

  async getSessionDiagnostics(): Promise<string> {
    return JSON.stringify({ version: 1, events: await readSessionDiagnostics(this.ctx.storage) });
  }

  async getRuntimeTelemetry(): Promise<EdgeRuntimeTelemetryV1> {
    return this.connectorTelemetry.read();
  }

  async bootstrapContractRollout(input: unknown): Promise<string> {
    if (this.contractReadbackRequired) {
      return JSON.stringify({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
    }
    // Fresh installation only. The caller must explicitly CAS against absence;
    // an absent rollout key on an otherwise populated DO is NOT a fresh install.
    if (!isRecord(input) || Object.keys(input).sort().join(",") !==
        "expectedActiveContractRevision,expectedState" ||
        input.expectedState !== "absent" ||
        !isMcpContractRevision(input.expectedActiveContractRevision)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_contract_bootstrap" } });
    }
    if (input.expectedActiveContractRevision !== EXPECTED_MCP_CONTRACT_REVISION) {
      return JSON.stringify({ status: 409, body: { error: "build_contract_mismatch" } });
    }
    try {
      const outcome = await this.ctx.storage.transaction(async (txn) => {
        const current = await txn.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
        if (current !== undefined) {
          // Idempotent replay is safe only for the exact initialized shape
          // with its valid matching catalog; do not repair corrupted state.
          if (isMcpContractRolloutState(current) &&
              Object.keys(current).sort().join(",") === "activeContractRevision,version" &&
              current.activeContractRevision === EXPECTED_MCP_CONTRACT_REVISION &&
              await readMcpCatalogSnapshot(txn, EXPECTED_MCP_CONTRACT_REVISION)) {
            return { status: 200, state: current, alreadyBootstrapped: true } as const;
          }
          return { status: 409, body: { error: "contract_rollout_already_initialized" } } as const;
        }
        // Even unrelated KV entries may represent a previous install. Never
        // infer a fresh DO from an absent contract key alone.
        if ((await txn.list({ limit: 1 })).size !== 0) {
          return { status: 409, body: { error: "bootstrap_storage_not_empty" } } as const;
        }
        // An attached connector/companion may already serve traffic before
        // the first KV write. Never seed the contract over a live connection.
        if (this.ctx.getWebSockets("connector").length !== 0 ||
            this.ctx.getWebSockets("companion").length !== 0) {
          return { status: 409, body: { error: "bootstrap_connections_present" } } as const;
        }
        const state: McpContractRolloutStateV1 = {
          version: 1,
          activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
        };
        await persistMcpCatalogSnapshot(txn, EDGE_BUILD_MCP_CATALOG);
        await txn.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, state);
        return { status: 200, state, alreadyBootstrapped: false } as const;
      });
      if (outcome.status !== 200) return JSON.stringify(outcome);
      this.contractRolloutState = outcome.state;
      this.hasPersistedContractRolloutState = true;
      this.activeMcpCatalog = EDGE_BUILD_MCP_CATALOG;
      this.controlRuntime = undefined;
      return JSON.stringify({
        status: 200,
        body: {
          status: outcome.alreadyBootstrapped ? "already-bootstrapped" : "bootstrapped",
          activeContractRevision: outcome.state.activeContractRevision,
        },
      });
    } catch {
      return JSON.stringify({ status: 503, body: { error: "contract_bootstrap_unavailable" } });
    }
  }

  async prepareContractRollout(input: unknown): Promise<string> {
    if (this.contractReadbackRequired) {
      return JSON.stringify({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
    }
    if (!isRecord(input) || Object.keys(input).sort().join(",") !==
        "expectedActiveContractRevision,expectedCandidateContractRevision" ||
        !isMcpContractRevision(input.expectedActiveContractRevision) ||
        !isMcpContractRevision(input.expectedCandidateContractRevision)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_contract_preparation" } });
    }
    const expectedActive = input.expectedActiveContractRevision;
    const expectedCandidate = input.expectedCandidateContractRevision;
    const outcome = await this.ctx.storage.transaction(async (txn) => {
      const stored = await txn.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
      if (!isMcpContractRolloutState(stored)) {
        return { status: 503, body: { error: "contract_rollout_state_unavailable" } } as const;
      }
      const prepared = prepareMcpContractRolloutState(
        stored, expectedActive, expectedCandidate, new Date().toISOString(),
      );
      if (!prepared.ok) {
        return {
          status: 409,
          body: {
            error: prepared.code,
            activeContractRevision: stored.activeContractRevision,
            ...(stored.candidateContractRevision === undefined
              ? {} : { candidateContractRevision: stored.candidateContractRevision }),
          },
        } as const;
      }
      // Explicit authenticated preparation owns candidate catalog persistence.
      // Keep snapshot + CAS rollout state atomic, including idempotent replays.
      if (!await readMcpCatalogSnapshot(txn, EXPECTED_MCP_CONTRACT_REVISION)) {
        await persistMcpCatalogSnapshot(txn, EDGE_BUILD_MCP_CATALOG);
      }
      if (!prepared.alreadyPrepared) {
        await txn.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, prepared.state);
        await txn.put(this.cutoverPairKey(expectedActive, expectedCandidate), {
          version: 1, operationId: null, phase: "prepared", at: prepared.state.preparedAt, epoch: crypto.randomUUID(),
        });
      }
      return {
        status: 200,
        state: prepared.state,
        changed: !prepared.alreadyPrepared,
      } as const;
    });
    if (outcome.status !== 200) {
      return JSON.stringify(outcome);
    }
    this.contractRolloutState = outcome.state;
    this.hasPersistedContractRolloutState = true;
    if (outcome.changed) {
      this.refreshOpenConnectorContractCompatibility();
      console.log(JSON.stringify({
        event: "edge_contract_rollout_prepared",
        activeContractRevision: outcome.state.activeContractRevision,
        candidateContractRevision: outcome.state.candidateContractRevision,
        preparedAt: outcome.state.preparedAt,
      }));
    }
    const candidate = outcome.state.candidateContractRevision;
    return JSON.stringify({
      status: 200,
      body: {
        status: outcome.changed ? "prepared" :
          candidate === undefined ? "already-active" : "already-prepared",
        activeContractRevision: outcome.state.activeContractRevision,
        ...(candidate === undefined ? {} : { candidateContractRevision: candidate }),
        candidateConnectorReady: candidate !== undefined &&
          this.getReadyConnectorForContractRevision(candidate) !== null,
      },
    });
  }


  async replaceContractCandidate(input: unknown): Promise<string> {
    if (this.contractReadbackRequired) {
      return JSON.stringify({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
    }
    if (!isRecord(input) || Object.keys(input).sort().join(",") !==
        "expectedActiveContractRevision,expectedCandidateContractRevision,expectedPreviousCandidateContractRevision,operationId" ||
        typeof input.operationId !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.operationId) ||
        !isMcpContractRevision(input.expectedActiveContractRevision) ||
        !isMcpContractRevision(input.expectedPreviousCandidateContractRevision) ||
        !isMcpContractRevision(input.expectedCandidateContractRevision)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_candidate_replacement" } });
    }
    const operationId = input.operationId;
    const expectedActive = input.expectedActiveContractRevision;
    const previousCandidate = input.expectedPreviousCandidateContractRevision;
    const nextCandidate = input.expectedCandidateContractRevision;
    if (nextCandidate !== EXPECTED_MCP_CONTRACT_REVISION) {
      return JSON.stringify({ status: 409, body: { error: "build_contract_mismatch" } });
    }
    const receiptKey = `edge:mcp-contract-candidate-replacement:v1:${operationId}`;
    try {
      const outcome = await this.ctx.storage.transaction(async (txn) => {
        const stored = await txn.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
        if (!isMcpContractRolloutState(stored)) {
          return { status: 503, error: "contract_rollout_state_unavailable" } as const;
        }
        const receipt = await txn.get<unknown>(receiptKey);
        if (receipt !== undefined) {
          if (!isRecord(receipt) || receipt.version !== 1 ||
              receipt.operationId !== operationId ||
              receipt.expectedActiveContractRevision !== expectedActive ||
              receipt.expectedPreviousCandidateContractRevision !== previousCandidate ||
              receipt.expectedCandidateContractRevision !== nextCandidate ||
              typeof receipt.replacedAt !== "string") {
            return { status: 409, error: "operation_id_conflict" } as const;
          }
          if (stored.activeContractRevision !== expectedActive ||
              stored.candidateContractRevision !== nextCandidate ||
              stored.preparedAt !== receipt.replacedAt ||
              !await readMcpCatalogSnapshot(txn, nextCandidate)) {
            return { status: 409, error: "replacement_state_changed" } as const;
          }
          return { status: 200, state: stored, replayed: true } as const;
        }
        const replaced = replaceMcpContractCandidateState(
          stored, expectedActive, previousCandidate, nextCandidate, new Date().toISOString(),
        );
        if (!replaced.ok) return { status: 409, error: replaced.code } as const;
        if (this.getReadyConnectorForContractRevision(previousCandidate) !== null) {
          return { status: 409, error: "previous_candidate_in_use" } as const;
        }
        // Never replace a candidate if the active catalog is missing or damaged.
        if (!await readMcpCatalogSnapshot(txn, expectedActive)) {
          return { status: 503, error: "active_catalog_unavailable" } as const;
        }
        if (!await readMcpCatalogSnapshot(txn, nextCandidate)) {
          await persistMcpCatalogSnapshot(txn, EDGE_BUILD_MCP_CATALOG);
        }
        await txn.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, replaced.state);
        await txn.put(this.cutoverPairKey(expectedActive, nextCandidate), {
          version: 1, operationId: null, phase: "prepared", at: replaced.state.preparedAt, epoch: crypto.randomUUID(),
        });
        await txn.put(receiptKey, {
          version: 1, operationId,
          expectedActiveContractRevision: expectedActive,
          expectedPreviousCandidateContractRevision: previousCandidate,
          expectedCandidateContractRevision: nextCandidate,
          replacedAt: replaced.state.preparedAt,
        });
        return { status: 200, state: replaced.state, replayed: false } as const;
      });
      if (outcome.status !== 200) {
        return JSON.stringify({ status: outcome.status, body: { error: outcome.error } });
      }
      this.contractRolloutState = outcome.state;
      this.hasPersistedContractRolloutState = true;
      if (!outcome.replayed) {
        this.refreshOpenConnectorContractCompatibility();
        console.log(JSON.stringify({
          event: "edge_contract_candidate_replaced",
          operationId, activeContractRevision: expectedActive,
          previousCandidateContractRevision: previousCandidate,
          candidateContractRevision: nextCandidate,
        }));
      }
      return JSON.stringify({
        status: 200,
        body: {
          status: outcome.replayed ? "already-replaced" : "replaced",
          operationId, activeContractRevision: expectedActive,
          candidateContractRevision: nextCandidate,
          candidateConnectorReady: this.getReadyConnectorForContractRevision(nextCandidate) !== null,
        },
      });
    } catch {
      return JSON.stringify({ status: 503, body: { error: "candidate_replacement_unavailable" } });
    }
  }

  async promoteContractRollout(input: unknown): Promise<string> {
    if (!isRecord(input) || Object.keys(input).filter(key => key !== "operationId" && key !== "reconcile" && key !== "expectedCandidateEpoch").sort().join(",") !==
        "expectedActiveContractRevision,expectedCandidateContractRevision" ||
        !isMcpContractRevision(input.expectedActiveContractRevision) ||
        !isMcpContractRevision(input.expectedCandidateContractRevision)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_contract_promotion" } });
    }
    return this.switchActiveContract("promote", input.expectedActiveContractRevision, input.expectedCandidateContractRevision,
      input.operationId, input.reconcile, input.expectedCandidateEpoch);
  }

  async rollbackContractRollout(input: unknown): Promise<string> {
    if (!isRecord(input) || Object.keys(input).filter(key => key !== "operationId" && key !== "reconcile").sort().join(",") !==
        "expectedActiveContractRevision,expectedPreviousContractRevision" ||
        !isMcpContractRevision(input.expectedActiveContractRevision) ||
        !isMcpContractRevision(input.expectedPreviousContractRevision)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_contract_rollback" } });
    }
    return this.switchActiveContract("rollback", input.expectedActiveContractRevision, input.expectedPreviousContractRevision, input.operationId, input.reconcile);
  }

  private cutoverPairKey(active: string, candidate: string): string {
    return "edge:mcp-contract-cutover:v1:pair:" + active + ":" + candidate;
  }

  // The epoch is a public, opaque CAS value. It is independent of the private
  // operation ID, does not grant access, and changes on every new preparation.
  private async candidateEpoch(): Promise<string | undefined> {
    const state = this.contractRolloutState;
    if (state.candidateContractRevision === undefined) return undefined;
    const key = this.cutoverPairKey(state.activeContractRevision, state.candidateContractRevision);
    const cycle = await this.ctx.storage.get<Record<string, unknown>>(key);
    return cycle?.version === 1 && cycle.at === state.preparedAt &&
      (cycle.phase === "prepared" || cycle.phase === "rolled-back") &&
      typeof cycle.epoch === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(cycle.epoch)
      ? cycle.epoch : undefined;
  }

  // Only a candidate staged before this protocol can lack an epoch.
  // A legacy broker may finish that cycle, never start it again.
  private async switchActiveContract(direction: "promote" | "rollback", from: string, to: string,
    operationId: unknown, reconcile: unknown, epoch?: unknown): Promise<string> {
    const isId = (id: unknown): id is string => typeof id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id);
    if (operationId !== undefined && !isId(operationId)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_cutover_id" } });
    }
    if (reconcile !== undefined && (reconcile !== true || operationId === undefined)) {
      return JSON.stringify({ status: 400, body: { error: "invalid_cutover_reconciliation" } });
    }
    if (epoch !== undefined && (operationId === undefined || !isId(epoch))) {
      return JSON.stringify({ status: 400, body: { error: "invalid_candidate_epoch" } });
    }
    const promote = direction === "promote";
    const pair = promote ? from + ":" + to : to + ":" + from;
    const cycleKey = this.cutoverPairKey(promote ? from : to, promote ? to : from);
    const requestKey = (id: string) => "edge:mcp-contract-cutover:v1:request:" + id;
    const receiptKey = operationId && requestKey(operationId);
    const unavailable = { status: 503, body: { error: "contract_rollout_state_unavailable" } } as const;
    if (this.contractReadbackRequired) return JSON.stringify(unavailable);
    // A hibernated session's cached view cannot authorize replacement of a
    // newer candidate. Read the state and the snapshots in the same transaction.
    const outcome = await this.ctx.storage.transaction(async (txn) => {
      const stored = await txn.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
      if (!isMcpContractRolloutState(stored)) {
        return unavailable;
      }
      const connector = this.getReadyConnectorForContractRevision(to);
      const runtime = connector ? this.readConnectorAttachment(connector)?.runtime : undefined;
      const ready = runtime?.catalogContractRevision;
      const now = new Date().toISOString();
      const result = promote
        ? promoteMcpContractRolloutState(stored, from, to, ready, now)
        : rollbackMcpContractRolloutState(stored, from, to, ready, now);
      const conflict = (error: string) => ({
        status: 409,
        body: {
          error,
          activeContractRevision: stored.activeContractRevision,
          ...(promote ? {
            expectedContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
            candidateContractRevision: stored.candidateContractRevision,
          } : { previousContractRevision: stored.previousContractRevision }),
        },
      } as const);
      if (!result.ok) return conflict(result.code);
      const replay = "alreadyPromoted" in result ? result.alreadyPromoted : result.alreadyRolledBack;
      // Bind the broker's UUID exactly once, in the same Durable Object
      // transaction as the rollout. A rollback recreates the same pair of
      // hashes, so the most recent cycle must also match before any replay.
      if (reconcile && !replay) return conflict("cutover_not_confirmed");
      const cycle = await txn.get<Record<string, unknown>>(cycleKey);
      if (cycle !== undefined) {
        if (!isRecord(cycle) || cycle.version !== 1 || typeof cycle.at !== "string" ||
            (cycle.phase !== "promoted" && cycle.phase !== "rolled-back" && cycle.phase !== "prepared") ||
            (cycle.epoch !== undefined && !isId(cycle.epoch))) {
          return conflict("cutover_state_changed");
        }
        if (cycle.operationId !== null && (!isId(cycle.operationId) ||
            await txn.get(requestKey(cycle.operationId)) !== pair)) {
          return conflict("cutover_operation_conflict");
        }
      }
      if (promote && epoch !== cycle?.epoch) return conflict("candidate_epoch_mismatch");
      if (promote && !replay) {
        // A request delayed before its first write has no receipt to check.
        // Bind it to this offer even if a rollback recreated the same pair.
        if (cycle && (!isId(epoch) || cycle.at !== stored.preparedAt || cycle.phase === "promoted")) {
          return conflict("candidate_epoch_mismatch");
        }
        if (receiptKey && await txn.get(receiptKey) !== undefined) {
          return conflict("cutover_operation_conflict");
        }
      } else {
        if (!cycle || cycle.operationId !== (operationId ?? null)) return conflict("cutover_operation_conflict");
        const rolledBack = !promote && replay;
        if (cycle.phase !== (rolledBack ? "rolled-back" : "promoted") ||
            cycle.at !== (rolledBack ? stored.preparedAt : stored.promotedAt)) {
          return conflict("cutover_state_changed");
        }
      }
      const catalog = await readMcpCatalogSnapshot(txn, to);
      if (!catalog) {
        return { status: 503, body: {
          error: promote ? "promoted_catalog_snapshot_unavailable" : "rollback_catalog_snapshot_unavailable",
        } } as const;
      }
      if (!replay) {
        // Keep the previous snapshot usable for an authenticated rollback.
        if (promote && !await readMcpCatalogSnapshot(txn, from)) {
          return { status: 503, body: { error: "active_catalog_unavailable" } } as const;
        }
        // Catalog I/O can outlive the selected connector. On transaction
        // retries both the persisted CAS and connector selection run again.
        const selected = this.getReadyConnectorForContractRevision(to);
        const current = selected ? this.readConnectorAttachment(selected)?.runtime : undefined;
        if (!runtime || !current || current.catalogContractRevision !== to ||
            current.connectorInstanceId !== runtime.connectorInstanceId ||
            current.connectionGeneration !== runtime.connectionGeneration) {
          return conflict(promote ? "candidate_not_ready" : "previous_not_ready");
        }
        await txn.put({
          [MCP_CONTRACT_ROLLOUT_STORAGE_KEY]: result.state,
          [cycleKey]: { version: 1, operationId: operationId ?? null,
            phase: promote ? "promoted" : "rolled-back", at: now,
            ...(promote ? (epoch ? { epoch } : {}) : { epoch: crypto.randomUUID() }) },
          ...(promote && receiptKey ? { [receiptKey]: pair } : {}),
        });
      }
      return { status: 200, state: result.state, catalog, replay } as const;
    }).catch(() => null);
    if (!outcome || outcome === unavailable) {
      // A lost reply does not prove a failed write. Stop routing, recover
      // from the persisted state, and never resubmit the transition here.
      this.contractReadbackRequired = true;
      this.#ownerTransport?.disconnect();
      this.hasPersistedContractRolloutState = false;
      this.activeMcpCatalog = null;
      this.invalidateContractCaches();
      if (!outcome) await this.recoverContractReadback();
      return JSON.stringify(unavailable);
    }
    if (outcome.status !== 200) return JSON.stringify(outcome);
    const { state, catalog, replay } = outcome;
    const changed = !replay || this.contractRolloutState.activeContractRevision !== state.activeContractRevision ||
      this.activeMcpCatalog === null;
    this.contractRolloutState = state;
    this.hasPersistedContractRolloutState = true;
    if (changed) {
      this.activeMcpCatalog = catalog;
      this.invalidateContractCaches();
    }
    this.refreshOpenConnectorContractCompatibility();
    return JSON.stringify({
      status: 200,
      body: {
        status: promote ? (replay ? "already-promoted" : "promoted") : (replay ? "already-rolled-back" : "rolled-back"),
        ...(operationId ? { operationId } : {}),
        activeContractRevision: state.activeContractRevision,
        ...(promote ? {} : { candidateContractRevision: state.candidateContractRevision }),
      },
    });
  }

  private invalidateContractCaches(): void {
    this.controlRuntime = undefined;
    this.primaryWorkspaceIds = null;
    this.workspaceMemoryReads.invalidateAll();
  }

  private async recoverContractReadback(): Promise<void> {
    if (!this.contractReadbackRequired) return;
    this.contractReadback ??= this.ctx.storage.transaction(async (txn) => {
      const state = await txn.get<unknown>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
      if (!isMcpContractRolloutState(state)) return null;
      const catalog = await readMcpCatalogSnapshot(txn, state.activeContractRevision);
      return catalog ? { state, catalog } : null;
    }).then((snapshot) => {
      if (!snapshot) return;
      this.contractRolloutState = snapshot.state;
      this.activeMcpCatalog = snapshot.catalog;
      this.invalidateContractCaches();
      this.refreshOpenConnectorContractCompatibility();
      this.hasPersistedContractRolloutState = true;
      this.contractReadbackRequired = false;
    }).catch(() => { /* Remain fenced until a later health read succeeds. */ })
      .finally(() => { this.contractReadback = undefined; });
    await this.contractReadback;
  }

  async migrateSingleUserIdentity(input: unknown): Promise<string> {
    const result = await this.migrateSingleUserIdentityResult(input);
    return JSON.stringify(result);
  }

  private async migrateSingleUserIdentityResult(
    input: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!isRecord(input) ||
        Object.keys(input).sort().join(",") !== "fromUserId,toUser" ||
        typeof input.fromUserId !== "string" ||
        !isRecord(input.toUser) ||
        Object.keys(input.toUser).sort().join(",") !== "createdAt,displayName,id" ||
        typeof input.toUser.id !== "string" ||
        typeof input.toUser.displayName !== "string" ||
        typeof input.toUser.createdAt !== "string") {
      return { status: 400, body: { error: "invalid_single_user_migration" } };
    }

    let runtime: EdgeControlPlaneRuntime;
    try {
      runtime = this.getControlRuntime();
    } catch (error) {
      if (error instanceof EdgeControlPlaneConfigurationError) {
        return { status: 503, body: { error: "edge_control_plane_not_configured" } };
      }
      throw error;
    }
    if (!(runtime.oauth instanceof EdgeOwnerOAuth)) {
      return { status: 409, body: { error: "single_user_migration_not_applicable" } };
    }

    try {
      const migration = await runtime.oauth.migrateSingleUserIdentity({
        fromUserId: input.fromUserId,
        toUser: {
          id: input.toUser.id,
          displayName: input.toUser.displayName,
          createdAt: input.toUser.createdAt,
        },
      });
      const disconnectedCompanions = this.disconnectCompanionsForUser(input.fromUserId);
      this.controlRuntime = undefined;
      return {
        status: 200,
        body: {
          status: migration.alreadyMigrated ? "already-migrated" : "migrated",
          user: {
            id: migration.user.id,
            displayName: migration.user.displayName,
            createdAt: migration.user.createdAt,
          },
          repositoryCount: migration.repositoryCount,
          deviceCount: migration.deviceCount,
          materializationCount: migration.materializationCount,
          disconnectedCompanions,
        },
      };
    } catch (error) {
      return {
        status: 409,
        body: {
          error: "single_user_migration_rejected",
          message: error instanceof Error ? error.message : "Single-user migration failed.",
        },
      };
    }
  }

  async recoverOwnerAccess(input: unknown): Promise<string> {
    const result = await this.recoverOwnerAccessResult(input);
    return JSON.stringify(result);
  }

  private async recoverOwnerAccessResult(input: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!isRecord(input) ||
        Object.keys(input).sort().join(",") !== "password" ||
        typeof input.password !== "string") {
      return { status: 400, body: { error: "invalid_owner_recovery" } };
    }

    let runtime: EdgeControlPlaneRuntime;
    try {
      runtime = this.getControlRuntime();
    } catch (error) {
      if (error instanceof EdgeControlPlaneConfigurationError) {
        return { status: 503, body: { error: "edge_control_plane_not_configured" } };
      }
      throw error;
    }

    if (!(runtime.oauth instanceof EdgeOwnerOAuth)) {
      return { status: 409, body: { error: "owner_recovery_not_applicable" } };
    }

    try {
      const recovered = await runtime.oauth.recoverAccess(input.password);
      return {
        status: 200,
        body: {
          status: "recovered",
          userId: recovered.userId,
          displayName: recovered.displayName,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const ambiguousIdentity = /Multiple legacy user profiles/u.test(message);
      return {
        status: ambiguousIdentity ? 409 : 400,
        body: {
          error: ambiguousIdentity
            ? "owner_recovery_identity_ambiguous"
            : "owner_recovery_rejected",
        },
      };
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (requestsObservation(request)) return this.#sessionPilot?.fetch(request) ?? observationDenied();
    if(isNativeRecoveryMetadataReceiptRequest(request)){
      return serveNativeRecoveryMetadataReceipt(request,this.edgeEnv,(auth,signal)=>
        this.#readRecoveryMetadataOnce?.(auth,signal,()=>this.#browserOnlyLane?.isNativeProviderQuiescent()===true)??Promise.resolve(null));
    }
    if (isNativeArtifactAcquireRequest(request)) {
      return serveNativeArtifactAcquire(request,this.edgeEnv,(auth,signal) =>
        this.#readNativeAcquireOnce?.(auth,signal,()=>this.#browserOnlyLane?.isNativeProviderQuiescent()===true) ?? Promise.resolve(null));
    }
    if (isNativeVm2RotationReceiptRequest(request)) {
      return serveNativeVm2RotationReceipt(request, this.edgeEnv, (auth, signal) =>
        this.#readNativeRotationOnce?.(auth, signal, () =>
          this.#browserOnlyLane?.isNativeProviderQuiescent() === true) ?? Promise.resolve(null));
    }
    if (isBrowserOnlyLaunchRelayRequest(request)) return this.#vm2LaunchRelay.fetch(request,()=>{
      const work=this.#wakeVerifiedNativeMaintenance?.(()=>this.#browserOnlyLane?.isNativeProviderQuiescent()===true);
      if(work)this.ctx.waitUntil(work);
      const recovery=this.#wakeFailedRecoveryObservation?.();if(recovery)this.ctx.waitUntil(recovery);
    });
    if(isNativeSignerRotationRequest(request)){
      return handleNativeSignerRotationRequest(request,this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
        q=>this.#readNativeSignerRotation?.(q)??Promise.resolve(null));
    }
    if (isVm2OffPrepareAuthorityRequest(request)) {
      return handleVm2OffPrepareAuthorityRequest(request,this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
        (intent,digest) => this.#readReservedNativeOffPrepare?.(intent,digest) ?? Promise.resolve(false));
    }
    if (isVm2OffAcquireAuthorityRequest(request)) {
      return handleVm2OffAcquireAuthorityRequest(request,this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
        (plan,digest) => this.#readReservedNativeOffAcquire?.(plan,digest) ?? Promise.resolve(false));
    }
    if (isVm2OffInstallAuthorityRequest(request)) {
      return handleVm2OffInstallAuthorityRequest(request,this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
        (intent,digest) => this.#readReservedNativeOffInstall?.(intent,digest) ?? Promise.resolve(false));
    }
    if(isVm2RecoveryLaunchAuthorityRequest(request))return handleVm2RecoveryLaunchAuthorityRequest(request,this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
      (intent,sha)=>this.#browserOnlyLane?.authorizeVm2LaunchClaim(intent,sha)??Promise.resolve(false));
    if(isVm2RecoverySignerPlacementRequest(request))return handleVm2RecoverySignerPlacementRequest(request,this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
      q=>this.#readRecoverySignerPlacement?.(q)??Promise.resolve(null));
    if (isVm2LaunchAuthorityRequest(request)) {
      return handleVm2LaunchAuthorityRequest(request, this.edgeEnv.MCP_VM2_LAUNCH_AUTHORITY_TOKEN,
        (intent, sha) => this.#browserOnlyLane?.authorizeVm2LaunchClaim(intent, sha) ?? Promise.resolve(false));
    }
    this.requestEntries.set(request, performance.now());
    const url = new URL(request.url);

    if (url.pathname === RECEIPT_READER_PATH) {
      if (this.edgeEnv.MCP_EDGE_ENABLED !== "true") return jsonResponse({error:"receipt_reader_unavailable"},503);
      const principal = async (owner: string): Promise<AuthenticatedEdgePrincipal | null> => {
        if (await this.accountStore.countUsers() !== 1 || (await this.accountStore.getUser(owner))?.id !== owner) return null;
        return {subject:"receipt-reader:"+owner,userId:owner,ownerScope:"owner",scopes:["workspaces:read"]};
      };
      // Relay only the private, scoped MCP calls, never the reader URL or bearer.
      const relayRequest = new Request(new URL("/mcp", request.url), {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, signal: request.signal,
      });
      return handleReceiptReader(request,this.edgeEnv,{
        inspect: async (owner,input) => {
          if (!await principal(owner)) return null;
          const state = await this.accountStore.inspectReceiptAdmission(owner,input.repositoryId,input.operationId,input.inventoryRevision);
          if (!state?.inventory) return state;
          const entries=state.inventory.materializations;
          return entries.length===input.sources.length && entries.every(entry=>input.sources.some(source=>source.materializationId===entry.id))
            ? state : null;
        },
        verify: async (owner,input) => {
          const actor=await principal(owner);
          return actor ? this.verifyReceiptAdmission(relayRequest,actor,input) : null;
        },
        page: async (owner,input) => {
          const actor=await principal(owner);
          return actor ? this.readReceiptSnapshotPage(relayRequest,actor,input) : null;
        },
      });
    }
    if (url.pathname === "/connector") {
      const intent = classifyBrowserOnlyWire(request, url);
      if (intent.kind === "unmarked") return classifyConnectorIngress(request, url) === "legacy-primary"
        ? this.handleConnectorUpgrade(request) : browserOnlyConnectorUnavailable();
      const lane = this.#browserOnlyLane;
      if (!lane || (intent.kind !== "issue" && intent.kind !== "attach")) return browserOnlyConnectorUnavailable();
      if (intent.kind === "attach") {
        const trace=this.edgeEnv.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"?
          createBrowserOnlyAttachDiagnostic("durable-object",request.signal):undefined;
        try {
          if(!await authorizeBrowserOnlyWire(this.#browserOnlyWireGate,request,url,this.edgeEnv,"durable-object","attach",()=>{
            trace?.mark("credential");
            if (trace) this.#nativePeerTrace?.attaching(intent.possession.attemptId, trace.progress);
          }))
            return browserOnlyConnectorUnavailable();
          trace?.mark("gate");
          return await lane.accept(request,(socket,tags)=>this.ctx.acceptWebSocket(socket,tags),intent.possession,trace);
        } finally {
          trace?.finish();
        }
      }
      const policy = await authorizeBrowserOnlyWire(this.#browserOnlyWireGate, request, url, this.edgeEnv, "durable-object", "issue");
      if (!policy) return browserOnlyConnectorUnavailable();
      const proof = await readBrowserOnlyChallengeWireProof(request);
      if (proof === null || request.signal.aborted) return browserOnlyConnectorUnavailable();
      const result = await issueBrowserOnlyChallengeFromRequest(this.ctx.storage, policy, proof,
        () => !!this.#browserOnlyLane && !this.#browserOnlyLane.hasLiveNativeBrowserProvider() &&
          this.#canIssueNativeBrowserChallenge?.() === true);
      if (result.kind === "issued") {
        this.#nativePeerTrace?.issued(result.challenge);
        return jsonResponse(result);
      }
      return result.kind === "unconfirmed"
        ? jsonResponse({ error: "connector_unavailable" }, 503) : browserOnlyConnectorUnavailable();
    }
    if (url.pathname === "/companion") {
      return this.handleCompanionUpgrade(request);
    }
    if (url.pathname === "/status") {
      return jsonResponse(await this.getStatus());
    }
    if (url.pathname === BROWSER_ONLY_DESKTOP_SETUP_PATH) {
      const origin = readBrowserOnlyDesktopOrigin(this.edgeEnv);
      if (acceptsBrowserOnlyDesktopSetup(request, origin)) {
        const desktop = this.getBrowserOnlyDesktop();
        if (desktop?.origin === origin) return desktop.setup(request);
      }
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === BROWSER_ONLY_ENROLLMENT_PATH) return this.handleBrowserOnlyEnrollmentRoute(request);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/devices")) {
      return this.handleDeviceAdminDashboard(request);
    }
    if (url.pathname.startsWith("/viewer/")) {
      return this.handleBrowserLiveViewer(request);
    }
    if (url.pathname === "/_viewer/frame" || url.pathname === "/_viewer/control" || url.pathname === "/_credentials/handoff" || url.pathname === "/_credentials/enroll") {
      return jsonResponse({ error: "not_found" }, 404);
    }
    if (isAllowedEdgeRequest(request.method, `${url.pathname}${url.search}`)) {
      return this.handleAllowedRequest(request);
    }

    return jsonResponse({ error: "not_found" }, 404);
  }

  private async handleBrowserOnlyEnrollmentRoute(request: Request): Promise<Response> {
    const unavailable = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    const readPolicy = () => readBrowserOnlyEnrollmentRoutePolicy(this.edgeEnv);
    if (!readPolicy() || request.signal.aborted) return unavailable();
    try {
      const ownerOAuth = this.getControlRuntime().oauth;
      if (!(ownerOAuth instanceof EdgeOwnerOAuth)) return unavailable();
      const lane = this.#browserOnlyLane;
      return new BrowserOnlyEnrollmentRoute(this.ctx.storage, {
        authenticate: password => ownerOAuth.authenticateViewer(password),
        credentialVersion: () => ownerOAuth.viewerCredentialVersion(),
        ...(lane ? { runBrowserOnlyAuthorityMutation: <T>(commit: () => Promise<T>) => lane.runAuthorityMutation(commit) } : {}),
      }, readPolicy,this.#readRecoveryContext).handle(request);
    } catch { return unavailable(); }
  }

  private async handleDeviceAdminDashboard(request: Request): Promise<Response> {
    let runtime: EdgeControlPlaneRuntime;
    try {
      runtime = this.getControlRuntime();
    } catch (error) {
      if (error instanceof EdgeControlPlaneConfigurationError) {
        return jsonResponse({ error: "edge_control_plane_not_configured" }, 503);
      }
      throw error;
    }
    const ownerOAuth = runtime.oauth;
    if (!(ownerOAuth instanceof EdgeOwnerOAuth)) {
      return jsonResponse({ error: "admin_requires_owner_accounts" }, 503);
    }
    const lane = this.#browserOnlyLane;
    const dashboard = new DeviceAdminDashboard(this.ctx.storage, {
      browserOnlySlot: readBrowserOnlySlotAdminSettings(this.edgeEnv),
      ...(lane ? { runBrowserOnlyAuthorityMutation: <T>(commit: () => Promise<T>) => lane.runAuthorityMutation(commit) } : {}),
      audit: (userId) => new CloudAuditStore(this.ctx.storage).latest(userId),
      authenticate: (password) => ownerOAuth.authenticateViewer(password),
      credentialVersion: () => ownerOAuth.viewerCredentialVersion(),
      devices: async (userId) => (await this.accountStore.listDevices(userId)).map((device) => ({
        id: device.id,
        displayName: device.displayName,
        platform: device.platform,
        status: device.revokedAt
          ? "revoked" as const
          : this.isCompanionDeviceOnline(device.id) ? "online" as const : "offline" as const,
        createdAt: device.createdAt,
        ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt }),
      })),
    });
    return dashboard.handle(request);
  }

  private async credentialSigningKey(userId?: string): Promise<string | undefined> {
    const keyHex = this.edgeEnv.MCP_CREDENTIAL_QUALIFICATION_HMAC;
    if (this.edgeEnv.MCP_CREDENTIAL_NATIVE_ENROLLMENT_ENABLED === "true") {
      if (keyHex) return undefined; // Never silently override an existing authority.
      const value = await this.ctx.storage.get<unknown>(NATIVE_CREDENTIAL_KEY);
      return validNativeCredentialKey(value) && value.state === "active" &&
        (userId === undefined || value.ownerUserId === userId) ? value.hmac : undefined;
    }
    return this.edgeEnv.MCP_CREDENTIAL_HANDOFF_ENABLED === "true" &&
      typeof keyHex === "string" && /^[0-9a-f]{64}$/u.test(keyHex) ? keyHex : undefined;
  }

  private async credentialQualificationEnabled(): Promise<boolean> {
    try { return (await this.credentialSigningKey()) !== undefined; }
    catch { return false; }
  }

  private async relayCredentialQualification(request: Request, userId: string,
    command: import("@mcp-access-stack/edge-protocol").CredentialInputRequest |
      { action: "issue"; operationId: string } | { action: "execute" | "cancel"; id: string },
    enrollmentProbeKey?: string): Promise<Response> {
    const keyHex = enrollmentProbeKey ?? await this.credentialSigningKey(userId).catch(() => undefined);
    if (!keyHex) return jsonResponse({ error: "qualification_disabled" }, 503);
    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) return jsonResponse({ error: "connector_unavailable" }, 503);
    try {
      const target = new URL(request.url);
      target.pathname = "/_credentials/handoff";
      target.search = "";
      const bytes = Uint8Array.from(keyHex.match(/../gu)!, hex => Number.parseInt(hex, 16));
      const key = await importCredentialServiceKey(bytes).finally(() => bytes.fill(0));
      const frame = await signCredentialServiceFrame(key, "request", JSON.stringify({ ownerUserId: userId, command }));
      const response = await this.relayAuthenticatedRequestTo(
        new Request(target, { method: "POST", headers: { "content-type": "application/json" }, signal: request.signal }),
        JSON.stringify(frame),
        { subject: `credential-owner:${userId}`, scopes: ["credentials:input"], ownerScope: "owner", userId },
        connector, EDGE_PROTOCOL_VERSION, undefined, 10_000,
      );
      if (!response.ok) return jsonResponse({ error: "qualification_outcome_unknown" }, 503);
      const receipt = await verifyCredentialServiceFrame(key, "response", await readCredentialServiceFrame(response), Date.now(), frame.nonce);
      if (!receipt) return jsonResponse({ error: "qualification_outcome_unknown" }, 503);
      const value = JSON.parse(receipt.body) as { status?: unknown; result?: unknown } | null;
      if (!value || Object.keys(value).sort().join(",") !== "result,status" ||
          typeof value.status !== "number" || ![200, 400, 403, 404, 409].includes(value.status)) {
        return jsonResponse({ error: "qualification_outcome_unknown" }, 503);
      }
      return Response.json(value.result, { status: value.status });
    } catch {
      return jsonResponse({ error: "qualification_outcome_unknown" }, 503);
    }
  }

  private async handleNativeCredentialEnrollment(request: Request, body: unknown,
    principal: AuthenticatedEdgePrincipal, args: Record<string, unknown>): Promise<Response> {
    if (this.edgeEnv.MCP_CREDENTIAL_NATIVE_ENROLLMENT_ENABLED !== "true" ||
        this.edgeEnv.MCP_CREDENTIAL_QUALIFICATION_HMAC ||
        this.activeMcpCatalog?.catalogMetadata.contractRevision !== EXPECTED_MCP_CONTRACT_REVISION ||
        !this.activeMcpCatalog.manifest.some(tool => tool.name === "remote_host_enrollment"))
      return mcpToolError(body, "CREDENTIAL_ENROLLMENT_DISABLED", "Native enrollment is disabled, the catalog is not active, or an independent credential authority already exists.");
    if (principal.ownerScope !== "owner" || !principal.userId || !parseAuthenticatedEdgePrincipal(principal))
      return mcpToolError(body, "PERMISSION_DENIED", "Individual owner authentication is required.");
    const ownerUserId = principal.userId;
    const { action, operationId, workspaceId } = args;
    if (Object.keys(args).sort().join(",") !== "action,operationId,workspaceId" ||
        !isCredentialTicketId(operationId) || workspaceId !== CREDENTIAL_WORKSPACE ||
        !["provision_credentials", "status_credential_key", "activate_credentials"].includes(String(action)))
      return mcpToolError(body, "INVALID_ARGUMENT", "Use only the bound operation ID and workspace. Never supply keys.");
    const safe = (status: string) => mcpToolSuccess(body, { workspaceId, operationId, status });
    try {
      const primaryIds = await this.ensurePrimaryWorkspaceIds(request, principal);
      if (!primaryIds) return safe("unavailable");
      const route = selectWorkspaceRuntime(this.getCompanionRouteCandidates(ownerUserId), workspaceId, primaryIds);
      if (route.kind !== "companion" || route.candidate.target.attachment.platform !== "windows") return safe("unavailable");
      const deviceId = route.candidate.deviceId;
      const binding = { operationId, ownerUserId, deviceId };
      const matches = (record: NativeCredentialKey) => record.operationId === operationId &&
        record.ownerUserId === ownerUserId && record.deviceId === deviceId;
      let record = await this.ctx.storage.get<unknown>(NATIVE_CREDENTIAL_KEY);
      if (record !== undefined && (!validNativeCredentialKey(record) || !matches(record))) return safe("operation_conflict");
      if (!record) {
        if (action !== "provision_credentials") return safe("not_found");
        const precheck = await readMcpStructuredContent(await this.relayAuthenticatedRequestTo(request,
          JSON.stringify({ jsonrpc: "2.0", id: "credential-bootstrap-precheck", method: "tools/call",
            params: { name: "remote_host_enrollment", arguments: { workspaceId, operationId, action: "status_credentials" } } }),
          principal, route.candidate.target.webSocket, COMPANION_PROTOCOL_VERSION));
        if (precheck?.status !== "bootstrap_installed" || precheck.workspaceId !== workspaceId ||
            precheck.operationId !== operationId) return safe("blocked");
        const pair = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 3072,
          publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["encrypt", "decrypt"]) as CryptoKeyPair;
        const wrappingKey = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))));
        const unwrapKey = await crypto.subtle.exportKey("jwk", pair.privateKey);
        const next: NativeCredentialKey = { ...binding, wrappingKey, unwrapKey, state: "reserved" };
        if (!validNativeCredentialKey(next)) throw Error("invalid_wrapping_key");
        record = await this.ctx.storage.transaction(async txn => {
          const previous = await txn.get<unknown>(NATIVE_CREDENTIAL_KEY);
          if (previous !== undefined) return previous;
          await txn.put(NATIVE_CREDENTIAL_KEY, next);
          return next;
        });
      }
      if (!validNativeCredentialKey(record) || !matches(record)) return safe("operation_conflict");
      const wrappingKey = record.wrappingKey;
      // The owner companion sees only the public wrapping key and ciphertext.
      // The shared Linux relay never receives the HMAC or unwrapping key.
      const relayKey = async (phase: "inspect_credential_key" | "provision_credential_key"): Promise<{status: string; wrappedKey?: string}> => {
        const target = new URL(request.url);
        target.pathname = "/_credentials/enroll";
        target.search = "";
        const receipt = await this.relayAuthenticatedRequestTo(
          new Request(target, { method: "POST", headers: { "content-type": "application/json" }, signal: request.signal }),
          JSON.stringify({ phase, operationId, wrappingKey }),
          { subject: "credential-enrollment:" + ownerUserId, scopes: ["credentials:enroll"], ownerScope: "owner", userId: ownerUserId },
          route.candidate.target.webSocket, COMPANION_PROTOCOL_VERSION, undefined, 90_000);
        if (!receipt.ok) return { status: "outcome_unknown" };
        const value: unknown = await receipt.json();
        if (!isRecord(value) || value.operationId !== operationId || typeof value.status !== "string")
          return { status: "outcome_unknown" };
        if (value.status === "key_provisioned") {
          if (Object.keys(value).sort().join(",") !== "operationId,status,wrappedKey" ||
              typeof value.wrappedKey !== "string" || !/^[A-Za-z0-9+/]{512}$/u.test(value.wrappedKey))
            return { status: "outcome_unknown" };
          return { status: value.status, wrappedKey: value.wrappedKey };
        }
        if (Object.keys(value).sort().join(",") !== "operationId,status" ||
            !["not_found", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(value.status))
          return { status: "outcome_unknown" };
        return { status: value.status };
      };
      const transition = async (expected: NativeCredentialKey["state"], next: NativeCredentialKey) =>
        this.ctx.storage.transaction(async txn => {
          const current = await txn.get<unknown>(NATIVE_CREDENTIAL_KEY);
          if (!validNativeCredentialKey(current) || !matches(current) || current.wrappingKey !== wrappingKey ||
              current.state !== expected) return false;
          await txn.put(NATIVE_CREDENTIAL_KEY, next);
          return true;
        });
      let observed = await relayKey("inspect_credential_key");
      if (observed.status === "not_found" && record.state === "reserved" && action === "provision_credentials") {
        if (!await transition("reserved", { ...record, state: "dispatched" })) return safe("busy");
        observed = await relayKey("provision_credential_key");
        if (observed.status === "key_provisioned") observed = await relayKey("inspect_credential_key");
      }
      if (observed.status !== "key_provisioned" || !observed.wrappedKey) {
        if (observed.status === "not_found" && record.state !== "reserved") return safe("outcome_unknown");
        return safe(observed.status);
      }
      let current = await this.ctx.storage.get<unknown>(NATIVE_CREDENTIAL_KEY);
      if (!validNativeCredentialKey(current) || !matches(current) || current.wrappingKey !== wrappingKey) return safe("operation_conflict");
      if (current.state === "reserved") return safe("operation_conflict");
      if (current.state === "dispatched") {
        const privateKey = await crypto.subtle.importKey("jwk", current.unwrapKey, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["decrypt"]);
        const ciphertext = Uint8Array.from(atob(observed.wrappedKey), char => char.charCodeAt(0));
        const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, ciphertext));
        let hmac: string;
        try {
          if (bytes.length !== 32) throw Error("invalid_qualification_key");
          hmac = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
        } finally { bytes.fill(0); }
        // Retire the one-use unwrapping key when the signing key is committed.
        const next: NativeCredentialKey = { ...binding, wrappingKey, hmac, wrappedKey: observed.wrappedKey, state: "provisioned" };
        if (!await transition("dispatched", next)) return safe("busy");
        current = next;
      }
      if (!validNativeCredentialKey(current) || (current.state !== "provisioned" && current.state !== "active") ||
          current.wrappedKey !== observed.wrappedKey) return safe("operation_conflict");
      if (action !== "activate_credentials") return safe(current.state === "active" ? "active" : "key_provisioned");
      // Signed read-only probe with an unknown ticket; the exact signed 404
      // proves matching owner and key without creating a ticket.
      const probe = await this.relayCredentialQualification(request, ownerUserId, { action: "inspect", id: crypto.randomUUID() }, current.hmac);
      const receipt: unknown = await probe.json();
      if (probe.status !== 404 || !isRecord(receipt) || Object.keys(receipt).join(",") !== "error" ||
          receipt.error !== "qualification_ticket_unavailable") return safe("blocked");
      if (current.state !== "active" && !await transition("provisioned", { ...current, state: "active" })) return safe("busy");
      return safe("active");
    } catch { return safe("outcome_unknown"); }
  }

  private async handleCredentialQualificationTool(request: Request, body: unknown,
    principal: AuthenticatedEdgePrincipal, args: Record<string, unknown>): Promise<Response> {
    if (!this.activeMcpCatalog?.manifest.some(tool => tool.name === "credential_qualification") ||
        !await this.credentialQualificationEnabled()) {
      return mcpToolError(body, "CREDENTIAL_QUALIFICATION_DISABLED", "Synthetic qualification is not enrolled and active.");
    }
    if (principal.ownerScope !== "owner" || !principal.userId ||
        !parseAuthenticatedEdgePrincipal(principal)) {
      return mcpToolError(body, "PERMISSION_DENIED", "Individual owner authentication is required.");
    }
    const action = args.action;
    const issue = action === "issue";
    if (issue ? Object.keys(args).sort().join(",") !== "action,operationId" || !isCredentialTicketId(args.operationId)
        : typeof action !== "string" || !["status", "execute", "cancel"].includes(action) ||
          Object.keys(args).sort().join(",") !== "action,ticketId" || !isCredentialTicketId(args.ticketId)) {
      return mcpToolError(body, "INVALID_ARGUMENT", "Use only the action and its UUID. Credentials must never be supplied to MCP.");
    }
    const ledger = new CredentialOperationLedger(this.ctx.storage, principal.userId);
    const unknown = () => mcpToolError(body, "QUALIFICATION_OUTCOME_UNKNOWN",
      "Qualification outcome is unknown. Reconcile the same operationId or ticketId; do not invent a new operation.");
    try {
      if (issue) {
        const operationId = args.operationId as string;
        const reservation = await ledger.beginIssue(operationId);
        const issued = (ticketId: string) => mcpToolSuccess(body, { qualificationOnly: true, ticketId,
          operationId });
        if (!reservation.dispatch) return reservation.ticketId ? issued(reservation.ticketId) : unknown();
        const response = await this.relayCredentialQualification(request, principal.userId, { action: "issue", operationId });
        if (!response.ok) return unknown();
        const value: unknown = await response.json();
        if (!isRecord(value) || Object.keys(value).join(",") !== "id" || !isCredentialTicketId(value.id)) return unknown();
        await ledger.bind(operationId, value.id);
        return issued(value.id);
      }
      const ticketId = args.ticketId as string;
      const safe = (state: string) => mcpToolSuccess(body, { qualificationOnly: true, ticketId, state });
      const previous = await ledger.inspect(ticketId);
      if (previous?.terminal) return safe(previous.terminal);
      // A signed inspection binds the ticket to the exact owner and operation,
      // including legacy tickets issued before the durable ledger was deployed.
      const command = { action: "inspect" as const, id: ticketId };
      const response = await this.relayCredentialQualification(request, principal.userId, command);
      if (!response.ok) {
        if (previous && response.status === 404) return safe("outcome_unknown");
        return previous || response.status === 503 ? unknown() :
          mcpToolError(body, "QUALIFICATION_REJECTED", "Qualification ticket is unavailable.");
      }
      const receipt = parseCredentialInputReceipt(await response.json(), command, principal.userId);
      if (!receipt || !isRecord(receipt.binding) || receipt.binding.workspaceId !== "mcp-access-stack" ||
          receipt.binding.provider !== "qualification" || receipt.binding.consumer !== "verify-synthetic" ||
          !isCredentialTicketId(receipt.binding.operationId) || typeof receipt.state !== "string") return unknown();
      await ledger.bind(receipt.binding.operationId, ticketId, true);
      const state = await ledger.observe(ticketId, receipt.state);
      if (action === "status" ||
          (action === "execute" && state !== "ready" && state !== "awaiting_input") ||
          (action === "cancel" && state !== "ready" && state !== "awaiting_input")) return safe(state);
      // Persist the single dispatch claim before contacting the isolated service.
      // A lost response, restart or concurrent tool call cannot re-execute it.
      if (!await ledger.claim(ticketId, action as "execute" | "cancel")) {
        return safe((await ledger.inspect(ticketId))?.terminal ?? "outcome_unknown");
      }
      if (action === "execute" && state === "awaiting_input") {
        // The same durable claim covers both delivery and execution. Never
        // re-send either mutation after an uncertain result or restart.
        const envelope = await encryptSyntheticQualification(receipt.challenge);
        const delivery = await this.relayCredentialQualification(request, principal.userId,
          { action: "submit", id: ticketId, envelope });
        if (!delivery.ok) return unknown();
        const delivered = parseCredentialStateReceipt(await delivery.json());
        if (!delivered || delivered.state !== "ready") return unknown();
      }
      const mutation = await this.relayCredentialQualification(request, principal.userId,
        { action: action as "execute" | "cancel", id: ticketId });
      if (!mutation.ok) return unknown();
      const result = parseCredentialStateReceipt(await mutation.json());
      if (!result) return unknown();
      return safe(await ledger.observe(ticketId, result.state));
    } catch {
      return unknown();
    }
  }

  private getBrowserOnlyViewerLane(): BrowserOnlyConnectorLane | ReturnType<typeof createNativeBrowserViewerEdge> | undefined {
    if (!selectsNativeBrowserViewer(this.edgeEnv)) {
      this.#nativeBrowserViewerEdge = undefined;
      return this.#browserOnlyLane;
    }
    // An explicit protected native dialect never falls back to the legacy
    // configured-site connector if its current authenticated port is absent.
    const ports = this.#nativeViewerWire?.ports;
    if (!ports) return undefined;
    if (this.#nativeBrowserViewerEdge?.ports !== ports) this.#nativeBrowserViewerEdge = {
      ports, lane: createNativeBrowserViewerEdge(ports),
    };
    return this.#nativeBrowserViewerEdge.lane;
  }

  private getBrowserOnlyReadOnlyViewer(): BrowserOnlyReadOnlyViewer | undefined {
    const lane = this.getBrowserOnlyViewerLane();
    const origin = readBrowserOnlyEnrollmentSlotPolicy(this.edgeEnv)?.origin;
    if (!lane || !origin) return undefined;
    const readProfile = () => {
      const profile = this.edgeEnv.MCP_BROWSER_ONLY_WATCH_PROFILE_ID;
      return this.edgeEnv.MCP_EDGE_ENABLED === "true" && this.edgeEnv.MCP_BROWSER_ONLY_WATCH_ENABLED === "true" &&
        readBrowserOnlyEnrollmentSlotPolicy(this.edgeEnv)?.origin === origin &&
        this.getBrowserOnlyViewerLane() === lane &&
        typeof profile === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(profile) ? profile : null;
    };
    if (readProfile() === null) return undefined;
    if (this.#browserOnlyWatch?.origin !== origin || this.#browserOnlyWatch.lane !== lane) this.#browserOnlyWatch = {
      origin, lane, viewer: new BrowserOnlyReadOnlyViewer({ origin, storage: this.ctx.storage, lane, readProfile }),
    };
    return this.#browserOnlyWatch.viewer;
  }

  private getBrowserOnlyDesktop(): ReturnType<typeof createBrowserOnlyDesktopComposition> | undefined {
    const origin = readBrowserOnlyDesktopOrigin(this.edgeEnv);
    const lane = this.getBrowserOnlyViewerLane();
    const viewer = this.getBrowserOnlyReadOnlyViewer();
    if (!origin || !lane || !viewer) return undefined;
    if (this.#browserOnlyDesktop?.origin === origin && this.#browserOnlyDesktopViewer === viewer) return this.#browserOnlyDesktop;
    try {
      const oauth = this.getControlRuntime().oauth;
      if (!(oauth instanceof EdgeOwnerOAuth)) return undefined;
      // Reuse only the established VM2-connection credential verifier, not
      // the old dashboard UI or its A cookie. Desktop gets its own challenge.
      const setup = new DeviceAdminDashboard(this.ctx.storage, {
        authenticate: password => oauth.authenticateViewer(password),
        credentialVersion: () => oauth.viewerCredentialVersion(),
        devices: async () => [],
      }, "vm2-connection");
      this.#browserOnlyDesktopViewer = viewer;
      return this.#browserOnlyDesktop = createBrowserOnlyDesktopComposition({
        origin, lane, setup, store: this.ctx.storage,
        readProtectedSetupSlot: () => readBrowserOnlyDesktopSetupSlot(this.edgeEnv),
        enabled: () => readBrowserOnlyDesktopOrigin(this.edgeEnv) === origin &&
          this.getBrowserOnlyReadOnlyViewer() === viewer,
        readWatchEligibility: (tx, viewerRequest, scope) => viewer.readDesktopWatchEligibility(tx, viewerRequest, scope),
      });
    } catch { return undefined; }
  }

  private async handleBrowserLiveViewer(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/viewer/runtime/") && path.endsWith("/desktop")) {
      const desktop = this.getBrowserOnlyDesktop();
      const scope = desktop && readBrowserOnlyDesktopSocketScope(request, desktop.origin);
      // Preserve the native 101. Never try the legacy frame/control path
      // if B setup, exact scope, or desktop PoP is unavailable.
      return desktop && scope ? desktop.socket(request, scope) :
        new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    let runtime: EdgeControlPlaneRuntime;
    try {
      runtime = this.getControlRuntime();
    } catch (error) {
      if (error instanceof EdgeControlPlaneConfigurationError) {
        return jsonResponse({ error: "edge_control_plane_not_configured" }, 503);
      }
      throw error;
    }
    const ownerOAuth = runtime.oauth;
    if (!(ownerOAuth instanceof EdgeOwnerOAuth)) {
      return jsonResponse({ error: "viewer_requires_owner_accounts" }, 503);
    }

    const browserOnly = this.getBrowserOnlyReadOnlyViewer();
    const viewer = new BrowserLiveViewer(this.ctx.storage, {
      ...(browserOnly ? {
        browserOnlyPage: (request, scope) => browserOnly.page(request, scope, this.getBrowserOnlyDesktop()?.enabled() === true),
        browserOnlyWireFrame: (request, scope) => browserOnly.frame(request, scope),
      } : {}),
      blockLegacyTab: tabId => hasReservedBrowserOnlyNativeTab(this.ctx.storage, tabId),
      blockLegacyRuntime: async (scope) => {
        const id = scope.runtimeId.toLowerCase();
        if (readBrowserOnlyEnrollmentSlotPolicy(this.edgeEnv)?.runtimeId === id) return true;
        try {
          const observed = await readBrowserOnlySlotAuthorityObservation(this.ctx.storage);
          if (observed === undefined) return false;
          const slot = readBrowserOnlySlotAuthorityRecord(observed);
          // Revocation retains the slot's reserved identity.
          if (slot) return slot.runtimeId === id;
        } catch { /* No classification from an unreadable auxiliary slot. */ }
        // Preserve a positively identified primary, not a fall back to it.
        // Do not use getOrCreatePrimaryRuntimeId: this fence makes no writes.
        if (await this.ctx.storage.get<string>(PRIMARY_RUNTIME_ID_STORAGE_KEY) !== scope.runtimeId) return true;
        const primary = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
        return primary === null || this.readConnectorAttachment(primary)?.runtime?.browserEpoch !== scope.browserEpoch;
      },
      authenticate: (accountPassword) =>
        ownerOAuth.authenticateViewer(accountPassword),
      credentialVersion: () => ownerOAuth.viewerCredentialVersion(),
      registerViewerDevice: async (userId, existingDeviceId) => {
        const device = await this.accountStore.registerDevice(userId, {
          ...(existingDeviceId === undefined ? {} : { deviceId: existingDeviceId }),
          displayName: "Browser live viewer",
          platform: "unknown",
        });
        return device.id;
      },
      viewerDeviceAuthorized: async (userId, deviceId) =>
        (await this.accountStore.getActiveDeviceForUser(userId, deviceId)) !== null,
      authorizeSource: (userId, scope) =>
        this.authorizeBrowserViewerSource(userId, scope),
      frame: async (viewerRequest, userId, scope, afterSeq, controlId) => {
        let targetSocket: WebSocket | undefined;
        let protocolVersion:
          | typeof EDGE_PROTOCOL_VERSION
          | typeof COMPANION_PROTOCOL_VERSION;

        if (scope.kind === "runtime") {
          const current = await this.getCurrentPrimaryBrowserAffinity();
          if (!current ||
              current.runtimeId !== scope.runtimeId ||
              current.browserEpoch !== scope.browserEpoch) {
            return jsonResponse({ error: "browser_offline" }, 503);
          }
          targetSocket = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) ?? undefined;
          protocolVersion = EDGE_PROTOCOL_VERSION;
        } else {
          const selected = this.getReadyCompanionsForUser(userId).find(
            ({ attachment }) =>
              attachment.deviceId === scope.deviceId &&
              attachment.capabilities?.includes("browser-live-view-v1"),
          );
          targetSocket = selected?.webSocket;
          protocolVersion = COMPANION_PROTOCOL_VERSION;
        }
        if (!targetSocket) {
          return jsonResponse({ error: "browser_offline" }, 503);
        }

        const target = new URL(viewerRequest.url);
        target.pathname = "/_viewer/frame";
        target.search = new URLSearchParams({
          taskId: scope.taskId,
          tabId: scope.tabId,
          afterSeq: String(afterSeq),
          ...(scope.kind === "runtime" && controlId ? { controlId } : {}),
        }).toString();
        return this.relayAuthenticatedRequestTo(
          new Request(target, { method: "GET", signal: viewerRequest.signal }),
          "",
          {
            subject: `viewer:${userId}`,
            scopes: ["workspaces:read"],
            ownerScope: "owner",
            userId,
          },
          targetSocket,
          protocolVersion,
          undefined,
          5_000,
        );
      },
      control: async (viewerRequest, userId, scope, body) => {
        const current = await this.getCurrentPrimaryBrowserAffinity();
        const targetSocket = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
        if (!current || current.runtimeId !== scope.runtimeId ||
            current.browserEpoch !== scope.browserEpoch || !targetSocket) {
          return jsonResponse({ error: "browser_offline" }, 503);
        }
        const target = new URL(viewerRequest.url);
        target.pathname = "/_viewer/control";
        target.search = "";
        // Authenticated owner input only; the internal route cannot be invoked
        // through MCP or a public Edge request.
        return this.relayAuthenticatedRequestTo(
          new Request(target, { method: "POST", headers: { "content-type": "application/json" }, signal: viewerRequest.signal }),
          body,
          { subject: `viewer:${userId}`, scopes: ["browser:manual-control"], ownerScope: "owner", userId },
          targetSocket, EDGE_PROTOCOL_VERSION, undefined, 10_000,
        );
      },
    });
    return viewer.handle(request);
  }

  private async authorizeBrowserViewerSource(
    userId: string,
    scope: BrowserViewerScope,
  ): Promise<boolean> {
    if (scope.kind === "runtime") {
      const [taskValue, tabValue, current] = await Promise.all([
        this.ctx.storage.get<unknown>(
          browserRuntimeAffinityKey(userId, "task", scope.taskId),
        ),
        this.ctx.storage.get<unknown>(
          browserRuntimeAffinityKey(userId, "tab", scope.tabId),
        ),
        this.getCurrentPrimaryBrowserAffinity(),
      ]);
      const taskAffinity = readBrowserRuntimeAffinity(taskValue);
      const tabAffinity = readBrowserRuntimeAffinity(tabValue);
      return current !== null &&
        current.runtimeId === scope.runtimeId &&
        current.browserEpoch === scope.browserEpoch &&
        taskAffinity?.runtimeId === scope.runtimeId &&
        taskAffinity.browserEpoch === scope.browserEpoch &&
        tabAffinity?.runtimeId === scope.runtimeId &&
        tabAffinity.browserEpoch === scope.browserEpoch;
    }

    if (!(await this.accountStore.getActiveDeviceForUser(
      userId,
      scope.deviceId,
    ))) {
      return false;
    }
    const [taskDevice, tabDevice] = await Promise.all([
      this.ctx.storage.get<string>(
        browserAffinityKey(userId, "task", scope.taskId),
      ),
      this.ctx.storage.get<string>(
        browserAffinityKey(userId, "tab", scope.tabId),
      ),
    ]);
    return taskDevice === scope.deviceId && tabDevice === scope.deviceId;
  }

  override webSocketMessage(webSocket: WebSocket, message: string | ArrayBuffer): void {
    const browserOnlyLane = this.#browserOnlyLane;
    if (browserOnlyLane?.ownsSocket(webSocket)) {
      if (typeof message === "string" && this.#nativeViewerWire.receive(webSocket,message)) return;
      if (typeof message === "string" && (message.startsWith('{"type":"native-member-') ||
          message.startsWith('{"type":"native-viewer-observed",')) && message.length <= 4096) {
        const peer = browserOnlyLane.nativeMemberPeer(webSocket);
        if (!peer) return;
        let frame: unknown;
        try { frame = JSON.parse(message); } catch { return; }
        if (!isRecord(frame) || JSON.stringify(frame) !== message) return;
        if (frame.type === "native-member-renew-confirmed" || frame.type === "native-member-retire-confirmed") {
          const id = frame.authorizationId;
          const known = frame.type === "native-member-renew-confirmed" && typeof id === "string" &&
            this.#nativeBrowserMembers.hasPendingRenewalConfirmation(webSocket,id);
          const complete = this.#nativeBrowserMembers.confirmed(webSocket, frame);
          if (known && typeof id === "string") {
            const now = Date.now();
            for (const [k,v] of this.#pendingNativeMemberAcks) if (v.expires <= now) this.#pendingNativeMemberAcks.delete(k);
            if (this.#pendingNativeMemberAcks.size < 20 && !this.#pendingNativeMemberAcks.has(id))
              this.#pendingNativeMemberAcks.set(id,{socket:webSocket,complete,expires:now+5000});
          }
          this.ctx.waitUntil(complete);
        } else if (frame.type === "native-viewer-observed") {
          const observed = readNativeViewerObservation(frame,webSocket,peer);
          if (!observed) return;
          const pending = this.pending.get(observed.requestId);
          if (pending?.connector === webSocket && pending.nativeMemberCapture &&
              pending.nativeMemberObserved?.grantId === observed.receipt.operationId) {
            if (!pending.nativeViewerObserved) pending.nativeViewerObserved = observed;
            else { delete pending.nativeViewerObserved; delete pending.nativeMemberCapture; delete pending.nativeMemberObserved; }
            return;
          }
          const done = this.#pendingNativeMemberAcks.get(observed.requestId);
          if (done?.socket === webSocket && done.expires > Date.now()) {
            this.#pendingNativeMemberAcks.delete(observed.requestId);
            this.ctx.waitUntil(done.complete.then(() => this.#nativeViewerWire.observeRefresh(observed)));
          }
        } else if (frame.type === "native-member-observed" && typeof frame.requestId === "string") {
          const pending = this.pending.get(frame.requestId);
          const capture = pending?.nativeMemberCapture;
          if (!pending || pending.connector !== webSocket || pending.nativeBrowserRpcId === undefined || !capture) return;
          const observed = readNativeMemberObservation(frame, peer, frame.requestId, capture.expected);
          // An unsolicited/duplicate/mismatched member may not become an
          // authorization source even if the provider posts a success later.
          if (!observed || pending.nativeMemberObserved) {
            delete pending.nativeMemberObserved;
            delete pending.nativeMemberCapture;
            return;
          }
          pending.nativeMemberObserved = observed;
        }
        return;
      }
      if (typeof message === "string" && message.includes('"http-response"') &&
          browserOnlyLane.isNativeBrowserProviderSocket(webSocket)) {
        if (utf8ByteLength(message) > MAX_EDGE_RESPONSE_BODY_BYTES + 64 * 1024) {
          this.failPendingRequestsForConnector(webSocket, "browser_provider_response_too_large");
          webSocket.close(1009, "Browser provider response too large");
          return;
        }
        const reply = parseConnectorToEdgeMessage(message);
        if (reply?.type === "http-response") {
          const pending = this.pending.get(reply.requestId);
          if (pending?.nativeBrowserRpcId === undefined || pending.connector !== webSocket) return;
          this.pending.delete(reply.requestId);
          clearTimeout(pending.timeout);
          pending.releaseAbort();
          const bytes = utf8ByteLength(reply.body);
          pending.observeResponseBytes?.(bytes);
          if (bytes > MAX_EDGE_RESPONSE_BODY_BYTES) {
            pending.resolve(jsonResponse({ error: "browser_provider_response_too_large" }, 502));
            return;
          }
          let rpc: unknown;
          try { rpc = JSON.parse(reply.body); } catch { /* Failed exact response below. */ }
          const success = reply.status >= 200 && reply.status < 300 && ![204, 205].includes(reply.status);
          const normalProviderError = [502, 503, 504].includes(reply.status) && isRecord(rpc) && isRecord(rpc.error);
          if (!isRecord(rpc) || JSON.stringify(rpc) !== reply.body || Object.keys(rpc).length !== 3 ||
              rpc.jsonrpc !== "2.0" || rpc.id !== pending.nativeBrowserRpcId ||
              Object.hasOwn(rpc, "result") === Object.hasOwn(rpc, "error") ||
              (!success && !normalProviderError)) {
            pending.resolve(jsonResponse({ error: "browser_provider_response_unconfirmed" }, 502));
            webSocket.close(1008, "Browser provider response mismatch");
            return;
          }
          if (success && isRecord(rpc.result) && rpc.result.isError !== true && pending.nativeMemberObserved) {
            pending.nativeMemberCapture?.complete(pending.nativeMemberObserved,pending.nativeViewerObserved);
          }
          // This provider does not own the client's OAuth, session or HTTP
          // controls, even when replying to a correlated native tool call.
          pending.resolve(new Response(reply.body, { status: reply.status,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }));
          return;
        }
      }
      this.ctx.waitUntil(browserOnlyLane.receiveBrowserOnlyMessage(webSocket, message));
      return;
    }
    if (typeof message !== "string") {
      this.#ownerTransport?.disconnect(webSocket);
      webSocket.close(1003, "Text messages only");
      return;
    }

    const companionAttachment = this.readCompanionAttachment(webSocket);
    if (companionAttachment) {
      this.ctx.waitUntil(this.handleCompanionMessage(webSocket, message, companionAttachment));
      return;
    }

    const attachment = this.readConnectorAttachment(webSocket);
    if (!attachment) {
      this.#ownerTransport?.disconnect(webSocket);
      webSocket.close(1008, "Invalid connector session");
      return;
    }
    const observation = this.#ownerTransport?.receive(webSocket, message);
    if (observation) {
      this.ctx.waitUntil(observation);
      return;
    }
    const parsed = parseConnectorToEdgeMessage(message);
    if (!parsed || parsed.protocolVersion !== attachment.protocolVersion) {
      this.#ownerTransport?.disconnect(webSocket);
      webSocket.close(1008, "Invalid connector message");
      return;
    }

    if (parsed.type === "connector-ready") {
      this.primaryWorkspaceIds = null;
      const runtime = "runtime" in parsed ? parsed.runtime : undefined;
      const contractCompatible = isConnectorContractCompatible(runtime, this.contractRolloutState);
      webSocket.serializeAttachment({
        role: "connector",
        ready: true,
        protocolVersion: attachment.protocolVersion,
        receiptConnectionId: attachment.receiptConnectionId ?? crypto.randomUUID(),
        disconnectRecorded: false,
        contractCompatible,
        ...(runtime === undefined ? {} : { connectionGeneration: runtime.connectionGeneration }),
        ...(runtime === undefined ? {} : { runtime }),
      } satisfies ConnectorAttachment);
      this.#ownerTransport?.ready(webSocket, message, attachment.ready);
      const selected = this.getPreferredExecutionReadyConnector();
      if (selected === webSocket) {
        this.updateConnectorTelemetry({
          type: "ready",
          at: new Date().toISOString(),
          ...(runtime === undefined ? {} : { runtime }),
        });
      }
      return;
    }

    if (parsed.type === "connector-wake-event") {
      if (!attachment.ready) return;
      this.ctx.waitUntil(this.acceptWakeEvent(webSocket, parsed.event, parsed.deliveryId, attachment.protocolVersion));
      return;
    }

    if (parsed.type === "connector-companion-update") {
      if (attachment.companionUpdates !== true) {
        webSocket.serializeAttachment({ ...attachment, companionUpdates: true } satisfies ConnectorAttachment);
      }
      this.relayCompanionUpdateRequest(parsed.request);
      return;
    }

    if (parsed.type === "connector-progress") {
      // The execution node serves every user; the planId it was handed names the plan.
      this.ctx.waitUntil(this.progressPlans.applyUpdate(parsed.update).then(() => undefined, () => undefined));
      return;
    }

    const pending = this.pending.get(parsed.requestId);
    if (pending && pending.connector !== webSocket) return;
    if ((!pending || pending.receiptDispatch) && attachment.ready && attachment.receiptConnectionId &&
        utf8ByteLength(parsed.body) <= MAX_EDGE_RESPONSE_BODY_BYTES) {
      // A late response may arrive after cancellation or DO reconstruction.
      // Only the persisted Edge-generated socket nonce + typed RPC ID can drain it.
      this.ctx.waitUntil(this.accountStore.reconcileReceiptDispatchReply(parsed.requestId,attachment.receiptConnectionId,parsed.status,parsed.body)
        .then(() => undefined, () => undefined));
    }
    if (!pending) return;

    pending.observeResponseBytes?.(utf8ByteLength(parsed.body));
    this.pending.delete(parsed.requestId);
    clearTimeout(pending.timeout);
    pending.releaseAbort();

    if (utf8ByteLength(parsed.body) > MAX_EDGE_RESPONSE_BODY_BYTES) {
      pending.resolve(jsonResponse({ error: "connector_response_too_large" }, 502));
      return;
    }

    if (attachment.protocolVersion === EDGE_PROTOCOL_VERSION) {
      this.updateConnectorTelemetry({
        type: "response",
        at: new Date().toISOString(),
        requestId: parsed.requestId,
      });
    }

    const headers = collectAllowedResponseHeaders(parsed.headers);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json; charset=utf-8");
    }
    headers.set("cache-control", "no-store");

    pending.resolve(new Response(
      parsed.status === 204 || parsed.status === 205 || parsed.status === 304
        ? null
        : parsed.body,
      { status: parsed.status, headers },
    ));
  }

  override webSocketClose(webSocket: WebSocket, code: number, _reason: string, wasClean: boolean): void {
    this.#ownerTransport?.disconnect(webSocket, code);
    if (this.#browserOnlyLane?.forget(webSocket)) {
      this.#nativeBrowserMembers.forget(webSocket);
      this.#nativeViewerWire.forget(webSocket);
      for (const [id,ack] of this.#pendingNativeMemberAcks) if (ack.socket === webSocket) this.#pendingNativeMemberAcks.delete(id);
      this.failPendingRequestsForConnector(webSocket, "browser_provider_disconnected");
      return;
    }
    this.recordConnectorDisconnect(webSocket, { source: "close", closeCode: code, wasClean });
    this.failPendingRequestsForConnector(webSocket, "connector_disconnected");
  }

  override webSocketError(webSocket: WebSocket, _error: unknown): void {
    this.#ownerTransport?.disconnect(webSocket);
    if (this.#browserOnlyLane?.forget(webSocket)) {
      this.#nativeBrowserMembers.forget(webSocket);
      this.#nativeViewerWire.forget(webSocket);
      for (const [id,ack] of this.#pendingNativeMemberAcks) if (ack.socket === webSocket) this.#pendingNativeMemberAcks.delete(id);
      this.failPendingRequestsForConnector(webSocket, "browser_provider_disconnected");
      return;
    }
    this.recordConnectorDisconnect(webSocket, { source: "error" });
    this.failPendingRequestsForConnector(webSocket, "connector_error");
  }
  private async handleAllowedRequest(request: Request): Promise<Response> {
    let runtime: EdgeControlPlaneRuntime;
    try {
      runtime = this.getControlRuntime();
    } catch (error) {
      if (error instanceof EdgeControlPlaneConfigurationError) {
        return jsonResponse({ error: "edge_control_plane_not_configured" }, 503);
      }
      throw error;
    }

    const diagnosticRequest = request.clone();
    const localResponse = await runtime.router.route(request);
    if (localResponse) {
      // A clone could pull the protected stream early and disclose bytes
      // before real downstream demand. The B response is never diagnostic input.
      if (isDedicatedBrowserOnlyReadResponse(localResponse)) {
        void diagnosticRequest.body?.cancel().catch(() => undefined);
        return localResponse;
      }
      await this.recordSessionDiagnostic(
        diagnosticRequest,
        localResponse.clone(),
        getMcpResponseDiagnostic(localResponse),
      );
      return localResponse;
    }
    const url = new URL(request.url);
    if (url.pathname === "/mcp" && (request.method === "GET" || request.method === "DELETE")) {
      let principal: AuthenticatedEdgePrincipal;
      try {
        principal = await runtime.authenticator.authenticate(request);
      } catch (error) {
        if (error instanceof EdgeAuthenticationError) {
          const response = error.toResponse();
          await this.recordSessionDiagnostic(request.clone(), response.clone());
          return response;
        }
        throw error;
      }
      const diagnosticRequest = request.clone();
      const response = await this.relayAuthenticatedRequest(request, "", principal);
      await this.recordSessionDiagnostic(diagnosticRequest, response.clone());
      return response;
    }

    return jsonResponse({ error: "edge_route_not_allowed" }, 404);
  }

  private async recordSessionDiagnostic(
    request: Parameters<typeof classifySessionDiagnostic>[0],
    response: Parameters<typeof classifySessionDiagnostic>[1],
    responseMetadata?: Parameters<typeof classifySessionDiagnostic>[3],
  ): Promise<void> {
    try {
      const event = await classifySessionDiagnostic(request, response, undefined, responseMetadata);
      if (!shouldPersistSessionDiagnostic(event)) return;
      await appendSessionDiagnostic(this.ctx.storage, event);
      console.log(JSON.stringify({ event: "mcp_session_diagnostic", ...event }));
    } catch {
      console.warn(JSON.stringify({ event: "mcp_session_diagnostic_failed" }));
    }
  }
  private getControlRuntime(): EdgeControlPlaneRuntime {
    if (this.contractReadbackRequired || !this.hasPersistedContractRolloutState) {
      throw new EdgeControlPlaneConfigurationError("Persisted contract rollout state is unavailable.");
    }
    if (!this.activeMcpCatalog) {
      throw new EdgeControlPlaneConfigurationError("Active MCP catalog snapshot is unavailable.");
    }
    const catalog = this.activeMcpCatalog;
    this.controlRuntime ??= createEdgeControlPlaneRuntime(
      this.edgeEnv,
      this.#ownerStorage,
      {
        isReady: () => this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== null,
        getGeneration: () => this.getExecutionReadyConnectorGeneration(),
        waitUntilReady: () => this.waitForExecutionReconnect(),
        execute: async (body, principal, request) => {
          if (!request) return createAgentUnavailableMcpResponse(body);
          return this.relayRoutedMcpRequest(
            request,
            body,
            principal,
            () => createAgentUnavailableMcpResponse(body),
          );
        },
      },
      catalog,
      {
        handle: async (body, principal, request) => {
          // Preserve the deployed release protocol during the catalog transition.
          // The old executor still validates the entire strict release input.
          if (isRecord(body) && isRecord(body.params) && body.params.name === "mcp_fluxo" &&
              isRecord(body.params.arguments) && body.params.arguments.operation === "update_mcp") {
            this.genericReleaseCalls.add(body);
            const { operation: _operation, ...releaseInput } = body.params.arguments;
            body.params.name = "mcp_update";
            body.params.arguments = releaseInput;
          }
          // Release-plan binding remains fail-closed. Progress on ordinary
          // tools is presentation-only, so its failure must not block execution.
          if (isRecord(body) && isRecord(body.params) && body.params.name === "mcp_update") {
            await this.progressPlans.startTool(body, principal.userId);
          } else {
            try {
              await this.progressPlans.startTool(body, principal.userId);
            } catch {
              console.warn(JSON.stringify({ event: "mcp_auto_progress_start_failed" }));
            }
          }
          const progress = await this.progressPlans.handle(body, principal.userId);
          if (progress) return progress;
          const cloudResponse = await this.repositoryControlPlane.handle(body, principal);
          if (cloudResponse || !request) return cloudResponse;
          return this.tryRelayCompanionMcpRequest(request, body, principal);
        },
      },
      async (body, principal, response, request) => {
        try {
          await this.progressPlans.finishTool(body, principal.userId, response);
          if (isRecord(body) && this.genericReleaseCalls.has(body)) {
            response = await this.progressPlans.stampReleaseCard(response, principal.userId);
          }
        } catch {
          console.warn(JSON.stringify({ event: "mcp_auto_progress_finish_failed" }));
        }
        try {
          response = await this.completionEvents.apply(body, principal.userId, response);
        } catch {
          // Completion notices must not turn a completed native operation into a failed call.
          console.warn(JSON.stringify({ event: "mcp_completion_event_delivery_deferred" }));
        }
        response = await this.attachPendingUserMessages(body, principal, response, request);
        return request
          ? this.appendCentralMemoryOnWorkspaceContext(request,body,principal,response,catalog)
          : response;
      },
      this.#browserOnlyLane ? async (owner, input, principal, request, wire) => {
        const lane = this.#browserOnlyLane;
        if (!lane) return null;
        const verifyClient: Parameters<typeof lane.requestBrowserOnlyOwnerOpen>[4] =
          (tx, expected) => owner.authenticatePinnedBrowserOnlyClient(request, tx, expected);
        const signal = wire?.signal ?? request.signal;
        const opened = await lane.requestBrowserOnlyOwnerOpen(input.operationId, input.siteId, signal, principal, verifyClient,
          wire !== undefined);
        if (!opened) return null;
        const viewerUrl = await this.getBrowserOnlyReadOnlyViewer()?.link(opened.receipt).catch(() => null);
        const result = { tab: viewerUrl ? { ...opened.tab, viewerUrl } : opened.tab };
        if (!wire) return result;
        if (await wire.waitForDemand(opened.receipt.expiresAtMs)) {
          await lane.emitBrowserOnlyOwnerOpen(opened.receipt, signal, principal, verifyClient,
            live => wire.emit(result, live));
        }
        return null;
      } : undefined,
      this.#browserOnlyLane ? async (owner, input, principal, request, signal, emit) => {
        const lane = this.#browserOnlyLane;
        if (!lane) return false;
        const verifyClient: Parameters<typeof lane.requestBrowserOnlyOwnerTabs>[3] =
          (tx, expected) => owner.authenticatePinnedBrowserOnlyClient(request, tx, expected);
        const tabId = browserVm2TabRef(input.openOperationId);
        if (input.operation === "tabs") {
          return lane.requestBrowserOnlyOwnerTabs(input.openOperationId, signal, principal, verifyClient,
            (stillLive, tabRefs) => emit({ operation: "tabs", tabRefs }, stillLive));
        }
        const expectedProfile = this.edgeEnv.MCP_BROWSER_ONLY_WATCH_PROFILE_ID;
        if (!expectedProfile) return false;
        return lane.requestBrowserOnlyOwnerScreenshot(input.openOperationId, input.captureId, expectedProfile,
          signal, principal, verifyClient, (jpeg, stillLive) => emit({ operation: "screenshot", tabId, jpeg }, stillLive));
      } : undefined,
      tabId => hasReservedBrowserOnlyNativeTab(this.ctx.storage, tabId),
      this.#browserOnlyLane ? <T>(commit: () => Promise<T>) => {
        const lane = this.#browserOnlyLane;
        if (!lane) throw new Error("Browser-only authority lane became unavailable.");
        return lane.runAuthorityMutation(commit);
      } : undefined,
      this.#browserOnlyLane ? async (owner, input, principal, request, signal, emit) => {
        const lane = this.#browserOnlyLane;
        const operationId = browserVm2OpenOperationOf(input.tabId);
        if (!lane || !operationId) return false;
        return lane.requestBrowserOnlyOwnerClose(operationId, input.closeOperationId, signal, principal,
          (tx, expected) => owner.authenticatePinnedBrowserOnlyClient(request, tx, expected), emit);
      } : undefined,
      this.#browserOnlyLane && this.edgeEnv.MCP_VM2_LAUNCH_RELAY_ENABLED === "true" && this.edgeEnv.MCP_VM2_LAUNCH_SIGNER
        ? true : undefined,
    );
    return this.controlRuntime;
  }

  private isCompanionDeviceOnline(deviceId: string): boolean {
    for (const webSocket of this.ctx.getWebSockets("companion")) {
      if (webSocket.readyState !== WebSocket.OPEN) continue;
      const attachment = webSocket.deserializeAttachment();
      if (typeof attachment === "object" && attachment !== null && "role" in attachment && attachment.role === "companion" && "deviceId" in attachment && attachment.deviceId === deviceId) return true;
    }
    return false;
  }

  private disconnectCompanionDevice(deviceId: string): void {
    for (const webSocket of this.ctx.getWebSockets("companion")) {
      const attachment = webSocket.deserializeAttachment();
      if (typeof attachment === "object" && attachment !== null && "role" in attachment && attachment.role === "companion" && "deviceId" in attachment && attachment.deviceId === deviceId) {
        try { webSocket.close(1008, "device revoked"); } catch { /* already closed */ }
      }
    }
  }

  private disconnectCompanionsForUser(userId: string): number {
    let disconnected = 0;
    for (const webSocket of this.ctx.getWebSockets("companion")) {
      const attachment = this.readCompanionAttachment(webSocket);
      if (!attachment || attachment.userId !== userId) continue;
      try {
        webSocket.close(1012, "identity migrated");
        disconnected += 1;
      } catch {
        // Already closed.
      }
    }
    return disconnected;
  }

  // The execution node finished something the agent may be waiting for; the
  // companions that can wake the ChatGPT conversation hear about it. MCP V3
  // serves one owner, so every ready companion is theirs.
  private async acceptWakeEvent(socket: WebSocket, event: WakeEvent, deliveryId: string | undefined,
    protocolVersion: number, ownerUserId?: string): Promise<void> {
    try {
      // The receipt proves durable ingress, not a new agent turn or user-visible delivery.
      const result = await this.completionEvents.record(event, ownerUserId);
      if (result === "rejected") {
        console.warn(JSON.stringify({ event: "mcp_completion_event_rejected" }));
        return;
      }
      if (result === "stored" && ownerUserId === undefined) this.relayWakeEvent(event);
      await this.progressPlans.finishPersistent(event, ownerUserId);
      if (deliveryId !== undefined) socket.send(JSON.stringify({ type: "edge-wake-ack", protocolVersion, deliveryId }));
    } catch {
      // No receipt on storage failure; the sender retains the event and retries.
      console.warn(JSON.stringify({ event: "mcp_completion_event_persist_failed" }));
    }
  }

  private relayWakeEvent(event: WakeEvent): void {
    const message = JSON.stringify({ type: "companion-wake-event", protocolVersion: COMPANION_PROTOCOL_VERSION, event });
    for (const webSocket of this.ctx.getWebSockets("companion")) {
      const attachment = this.readCompanionAttachment(webSocket);
      if (!attachment?.ready || webSocket.readyState !== WebSocket.OPEN ||
          !attachment.capabilities?.includes(WAKE_EVENTS_CAPABILITY) ||
          // An older companion closes the connection on an event kind it does not know.
          (event.kind === "update" && !attachment.capabilities.includes(UPDATE_WAKE_CAPABILITY))) continue;
      try {
        webSocket.send(message);
      } catch {
        // That companion reconnects; the agent can still read the result itself.
      }
    }
  }

  // The execution node asks the companions to install its update's Windows
  // release; each answers with where it stands. MCP V3 serves one owner, so
  // every ready companion that can install one is theirs.
  private relayCompanionUpdateRequest(request: CompanionUpdateRequest): void {
    const message = JSON.stringify({ type: "companion-update-request", protocolVersion: COMPANION_PROTOCOL_VERSION, request });
    for (const webSocket of this.ctx.getWebSockets("companion")) {
      const attachment = this.readCompanionAttachment(webSocket);
      if (!attachment?.ready || webSocket.readyState !== WebSocket.OPEN ||
          !attachment.capabilities?.includes(COMPANION_UPDATE_CAPABILITY)) continue;
      try {
        webSocket.send(message);
      } catch {
        // The node asks again while it waits.
      }
    }
  }

  private relayCompanionUpdateStatus(status: CompanionUpdateStatus): void {
    const message = JSON.stringify({ type: "edge-companion-update-status", protocolVersion: EDGE_PROTOCOL_VERSION, status });
    for (const webSocket of this.ctx.getWebSockets("connector")) {
      // An older connector closes the connection on a message it does not know.
      if (this.readConnectorAttachment(webSocket)?.companionUpdates !== true || webSocket.readyState !== WebSocket.OPEN) continue;
      try {
        webSocket.send(message);
      } catch {
        // The companion answers the next request again.
      }
    }
  }

  private getReadyCompanionsForUser(
    userId: string,
    deviceId?: string,
  ): Array<{ webSocket: WebSocket; attachment: CompanionAttachment }> {
    const companions: Array<{ webSocket: WebSocket; attachment: CompanionAttachment }> = [];
    for (const webSocket of this.ctx.getWebSockets("companion")) {
      const attachment = this.readCompanionAttachment(webSocket);
      if (!attachment || !isCompanionEligibleForUser({
        online: webSocket.readyState === WebSocket.OPEN,
        ready: attachment.ready,
        userId: attachment.userId,
        ...(attachment.deviceId === undefined ? {} : { deviceId: attachment.deviceId }),
      }, userId, deviceId)) continue;
      companions.push({ webSocket, attachment });
    }
    return companions;
  }

  private async isOfflineDeviceWorkspace(userId: string, workspaceId: string): Promise<boolean> {
    if (this.primaryWorkspaceIds?.has(workspaceId)) return false;
    const materializations = [];
    for (const { repository } of await this.accountStore.listRepositories(userId)) {
      materializations.push(...await this.accountStore.listMaterializations(userId, repository.id));
    }
    return isOfflineDeviceWorkspace(materializations, workspaceId, this.primaryWorkspaceIds);
  }

  private getCompanionRouteCandidates(userId: string) {
    return this.getReadyCompanionsForUser(userId).map(({ webSocket, attachment }) => ({
      target: { webSocket, attachment },
      deviceId: attachment.deviceId!,
      workspaceIds: (attachment.workspaces ?? []).map((workspace) => workspace.workspaceId),
    }));
  }

  private async relayRoutedMcpRequest(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal,
    unavailableResponse?: () => Response,
  ): Promise<Response> {
    const invocation = readMcpToolInvocation(body);
    const session = progressSession(body);
    const workspaceId = invocation?.arguments.workspaceId;
    // Memory and recovery remain available even if the context authority is down.
    // Ordinary scoped work starts with the existing native context operation.
    const contextExempt = new Set(["get_workspace_context", "memory_context", "memory_update", "memory_recovery_export",
      "get_release_state", "get_background_task", "wait_background_task", "github_get_commit_checks",
      "github_wait_commit_checks_watch", "mcp_update", "release_orchestrator", "github_workflow_operation"]);
    if(principal.userId && session && invocation && typeof workspaceId==="string" &&
      !contextExempt.has(invocation.name)){
      const reason=this.workspaceMemoryReads.requiredReason(principal.userId,session,workspaceId);
      if(reason)return mcpToolError(body,"MEMORY_CONTEXT_REQUIRED",
        "Context receipt reason: "+reason+". Call get_workspace_context for this workspace now; read current governance and relevant context, then retry this unchanged operation. This is a technical read, not a request for user approval. The original operation was not dispatched.");
    }
    const companionResponse = await this.tryRelayCompanionMcpRequest(
      request,
      body,
      principal,
      unavailableResponse,
    );
    if (companionResponse) return companionResponse;
    const primaryResponse = await this.relayAuthenticatedRequest(
      request,
      JSON.stringify(body),
      principal,
      unavailableResponse,
    );
    if (principal.userId && invocation?.name === "memory_update") {
      if(typeof invocation.arguments.recordId==="string" && invocation.arguments.recordId.startsWith(GOVERNANCE_QUERY))
        this.workspaceMemoryReads.invalidateUser(principal.userId);
      try {
        if(invocation.arguments.action==="activate_legacy"){
          await mirrorLegacyActivationResponse(
            this.ctx.storage,principal.userId,invocation.arguments,primaryResponse,
          );
        }else if(invocation.arguments.action==="import_legacy"){
          await mirrorLegacyImportResponse(
            this.ctx.storage,principal.userId,invocation.arguments,primaryResponse,
          );
        }else{
          await mirrorMemoryUpdateResponse(
            this.ctx.storage,principal.userId,invocation.arguments,primaryResponse,
          );
        }
      } catch {
        // The Oracle commit may already be durable. Never report a successful
        // backup or repeat with a new ID; reissue the SAME operationId.
        return mcpToolError(body, "MEMORY_RECOVERY_PENDING",
          "Oracle may have committed; retry the same operationId to reconcile the off-host recovery copy.");
      }
    }
    if(principal.userId && invocation &&
      (invocation.name==="mcp_update" || invocation.name==="github_merge_pull_request" ||
       invocation.name==="github_workflow_operation" || invocation.name==="get_background_task")){
      try{
        await mirrorNativeCheckpointResponse(
          this.ctx.storage,principal.userId,invocation.name,primaryResponse,
          async repositoryId=>{
            const access=await this.accountStore.getRepositoryForUser(principal.userId!,repositoryId);
            return !!access && access.role!=="viewer";
          },
        );
      }catch{
        return markNativeCheckpointDeferred(primaryResponse);
      }
    }
    if (principal.userId && invocation?.name.startsWith("browser_")) {
      await this.recordPrimaryBrowserAffinity(
        principal.userId,
        invocation,
        primaryResponse.clone(),
      );
      const runtimeAffinity = await this.getCurrentPrimaryBrowserAffinity();
      if (runtimeAffinity) {
        return this.attachBrowserViewerLinks(primaryResponse, {
          kind: "runtime",
          runtimeId: runtimeAffinity.runtimeId,
          browserEpoch: runtimeAffinity.browserEpoch,
        });
      }
    }
    return primaryResponse;
  }

  private async appendCentralMemoryOnWorkspaceContext(
    request:Request,body:unknown,principal:AuthenticatedEdgePrincipal,response:Response,catalog:EdgeMcpCatalog,
  ):Promise<Response>{
    const invocation=readMcpToolInvocation(body);
    if(!principal.userId||invocation?.name!=="get_workspace_context"||
      typeof invocation.arguments.workspaceId!=="string"||!response.ok)return response;
    if(!await readMcpStructuredContent(response.clone()))return response;
    const catalogUnchanged=()=>this.activeMcpCatalog===catalog &&
      this.contractRolloutState.activeContractRevision===catalog.catalogMetadata.contractRevision;
    const catalogChanged=()=>appendMemoryContextText(response,
      "MCP V3 Central Memory catalog changed during workspace context read. Retry workspace context.",true);
    if(!catalogUnchanged())return catalogChanged();
    const projectGovernanceEnabled=supportsRepositoryGovernance(catalog.catalogMetadata.contractRevision);
    const session=progressSession(body);
    const workspaceId=invocation.arguments.workspaceId;
    const sequence=session?this.workspaceMemoryReads.beginRead(principal.userId,session,workspaceId):undefined;
    const markRead=()=>{if(catalogUnchanged()&&session&&sequence!==undefined)this.workspaceMemoryReads.markRead(principal.userId!,session,workspaceId,sequence);};
    let repositoryId:string|null=null;
    try{
      const repositories=await this.accountStore.listRepositories(principal.userId);
      // System governance belongs to the authenticated owner's canonical MCP
      // repository. It is never borrowed from a different owner's account.
      const governanceRepos=repositories.filter(item=>item.role==="owner" &&
        item.repository.normalizedName==="mcp-access-stack");
      let governance:string|undefined;
      let authorityRepositoryId:string|undefined;
      if(governanceRepos.length===1){
        const authorityId=governanceRepos[0]!.repository.id;
        const policyResponse=await this.relayAuthenticatedRequest(request,JSON.stringify({
          jsonrpc:"2.0",id:"edge-memory-governance-"+crypto.randomUUID(),
          method:"tools/call",params:{name:"memory_context",arguments:{
            workspaceId:"mcp-access-stack",repositoryId:authorityId,query:GOVERNANCE_QUERY,limit:12,
          }},
        }),principal);
        const policyData=await readMcpStructuredContent(policyResponse);
        const complete=policyData?.repositoryId===authorityId && policyData.legacyStatus==="active"
          ?governanceBriefing(policyData.records):null;
        if(!complete)return appendMemoryContextText(response,
          "MCP V3 Central Memory governance incomplete or unavailable. Do not treat old rules as current. Reconcile the authority using memory_context; native recovery and deployment diagnostics remain available.",true);
        governance=complete;
        authorityRepositoryId=authorityId;
      }else if(governanceRepos.length>1){
        return appendMemoryContextText(response,"MCP V3 Central Memory governance authority ambiguous; reconcile repository mapping.",true);
      }
      repositoryId=await findMemoryRepositoryId(
        invocation.arguments.workspaceId,repositories,
        id=>this.accountStore.listMaterializations(principal.userId!,id),
        {
          userId:principal.userId,
          isActiveDevice:async deviceId=>!!await this.accountStore.getActiveDeviceForUser(principal.userId!,deviceId),
          ...(authorityRepositoryId===undefined?{}:{authorityRepositoryId}),
        },
      );
      if(!repositoryId){
        if(governance){
          const note=memoryContextMessage("unmapped workspace",[],governance)!;
          const updated=await appendMemoryContextText(response,note+"\nNo repository context mapped to this workspace.",true);
          if(updated!==response)markRead();
          return updated;
        }
        markRead();return response;
      }
      // The Oracle monitor writes independently of conversations. On the first
      // authenticated workspace read, catch up its off-host recovery receipts.
      // A cursor is recovery bookkeeping only; Oracle remains the authority.
      const cursorKey="central-memory-monitor-cursor:v1:"+principal.userId+":"+repositoryId;
      const activeConnector=this.getPreferredExecutionReadyConnector();
      const instanceId=activeConnector
        ?this.readConnectorAttachment(activeConnector)?.runtime?.connectorInstanceId
        :undefined;
      const previousCursor=await this.ctx.storage.get<{instanceId:string;seq:number}>(cursorKey);
      // Reset after Oracle process replacement: a verified disaster restore may
      // reconstruct SQLite event sequence numbers in a different order.
      let cursor=instanceId!==undefined && previousCursor?.instanceId===instanceId &&
        Number.isSafeInteger(previousCursor.seq) && previousCursor.seq>=0
        ?previousCursor.seq:0;
      const authorized=await this.accountStore.getRepositoryForUser(principal.userId,repositoryId);
      if(!authorized)return appendMemoryContextText(response,
        "MCP V3 Central Memory repository access no longer available. Reconcile workspace context.",true);
      let projectGovernance:string|undefined;
      if(projectGovernanceEnabled&&repositoryId!==authorityRepositoryId){
        const projectPolicyResponse=await this.relayAuthenticatedRequest(request,JSON.stringify({
          jsonrpc:"2.0",id:"edge-memory-project-governance-"+crypto.randomUUID(),
          method:"tools/call",params:{name:"memory_context",arguments:{
            workspaceId:"mcp-access-stack",repositoryId,query:GOVERNANCE_QUERY,limit:12,
          }},
        }),principal);
        const complete=repositoryGovernanceBriefing(await readMcpStructuredContent(projectPolicyResponse),repositoryId);
        if(complete===null)return appendMemoryContextText(response,
          "MCP V3 Central Memory repository governance incomplete or unavailable. Reconcile the selected repository's policy using memory_context.",true);
        projectGovernance=complete;
      }
      const canMirror=authorized.role!=="viewer" && instanceId!==undefined;
      let briefingData:Record<string,unknown>|null=null;
      let backupPending=false;
      for(let page=0;page<8;page++){
        const memoryBody=JSON.stringify({
          jsonrpc:"2.0",id:"edge-memory-context-"+crypto.randomUUID(),
          method:"tools/call",params:{name:"memory_context",arguments:{
            workspaceId:"mcp-access-stack",repositoryId,limit:8,
            ...(canMirror?{monitorAfterSeq:cursor}:{}),
          }},
        });
        const memoryResponse=await this.relayAuthenticatedRequest(
          request,memoryBody,principal,
        );
        const data=await readMcpStructuredContent(memoryResponse);
        if(!data||data.repositoryId!==repositoryId){
          return appendMemoryContextText(response,
            "MCP V3 Central Memory unavailable: verify the Oracle authority and its recovery archive.",true);
        }
        // Legacy activation is required only for the MCP system repository.
        // Ordinary projects may have native records with no legacy import.
        if(governanceRepos.some(item=>item.repository.id===repositoryId) && data.legacyStatus!=="active")
          return appendMemoryContextText(response,"MCP V3 Central Memory authority not active.",true);
        briefingData??=data;
        if(!canMirror)break;
        if(data.monitorRecovery===undefined)break; // Older connector; no independent observations.
        try {
          const synced=await mirrorMonitorRecoveryPage(this.ctx.storage,
            principal.userId,repositoryId,cursor,data.monitorRecovery);
          cursor=synced.nextAfterSeq;
          await this.ctx.storage.transaction(async txn=>{
            const previous=await txn.get<{instanceId:string;seq:number}>(cursorKey);
            if(previous?.instanceId!==instanceId || (previous?.seq??-1)<cursor)
              await txn.put(cursorKey,{instanceId,seq:cursor});
          });
          if(!synced.hasMore)break;
          if(page===7)backupPending=true;
        }catch {
          backupPending=true;break; // Never claim the off-host mirror succeeded.
        }
      }
      const note=memoryContextMessage(repositoryId,briefingData?.records,governance,projectGovernance);
      const warning=backupPending
        ?"\nOperational-monitor recovery copy pending; Oracle data remains authoritative. Retry workspace context to reconcile.":"";
      if(!catalogUnchanged())return catalogChanged();
      if(!note&&!warning){markRead();return response;}
      const updated=await appendMemoryContextText(response,(note??"")+warning,true);
      if(!catalogUnchanged())return catalogChanged();
      if(updated!==response)markRead();
      return updated;
    }catch{
      // Workspace diagnostics remain accessible, but authority is unknown.
      return appendMemoryContextText(response,
        "MCP V3 Central Memory unavailable: reconcile the activated authority "+
        "and its off-host recovery. Do not assume empty memory or silently "+
        "fall back to .codex.",true);
    }
  }

  private async handleGitReceiptOrigin(
    request: Request, body: unknown, principal: AuthenticatedEdgePrincipal,
    args: Record<string, unknown>,
  ): Promise<Response> {
    if (principal.ownerScope !== "owner" || !principal.userId || !parseAuthenticatedEdgePrincipal(principal)) {
      return mcpToolError(body, "PERMISSION_DENIED", "Individual repository owner authentication is required.");
    }
    const { workspaceId, repositoryId } = args;
    if (Object.keys(args).sort().join(",") !== "repositoryId,workspaceId" ||
        typeof workspaceId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(workspaceId) ||
        typeof repositoryId !== "string" ||
        !/^repo_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(repositoryId)) {
      return mcpToolError(body, "INVALID_ARGUMENT", "Select only the current workspace and repository.");
    }
    const userId = principal.userId;
    const safe = (result: ReceiptOriginEvidence) => mcpToolSuccess(body, result);
    const unavailable = () => safe({ status: "unavailable", reason: "unsupported_or_unavailable" });
    const unresolved = () => safe({ status: "insufficient", reason: "scope_unresolved" });
    try {
      const access = await this.accountStore.getRepositoryForUser(userId, repositoryId);
      if (!access || access.role !== "owner" || access.repository.ownerUserId !== userId) {
        return mcpToolError(body, "PERMISSION_DENIED", "Repository ownership is required.");
      }
      const readBinding = async () => {
        const current = await this.accountStore.getRepositoryForUser(userId, repositoryId);
        if (!current || current.role !== "owner" || current.repository.ownerUserId !== userId) return null;
        const materials = (await this.accountStore.listMaterializations(userId, repositoryId))
          .filter(value => value.workspaceId === workspaceId && value.repositoryId === repositoryId && value.userId === userId);
        if (materials.length !== 1) return null;
        const material = materials[0]!;
        if (!material.deviceId || material.platform !== "windows" ||
            (await this.accountStore.getActiveDeviceForUser(userId, material.deviceId))?.platform !== "windows") return null;
        const mapped = await findMemoryRepositoryId(workspaceId, await this.accountStore.listRepositories(userId),
          id => this.accountStore.listMaterializations(userId, id),
          { userId, isActiveDevice: async id => !!await this.accountStore.getActiveDeviceForUser(userId, id) });
        if (mapped !== repositoryId) return null;
        return { repository: current.repository, material, deviceId: material.deviceId };
      };
      const binding = await readBinding();
      if (!binding) return unresolved();
      const primaryIds = await this.ensurePrimaryWorkspaceIds(request, principal);
      if (!primaryIds) return unavailable();
      const select = () => selectWorkspaceRuntime(this.getCompanionRouteCandidates(userId), workspaceId, primaryIds);
      const route = select();
      if (route.kind === "collision") return safe({ status: "ambiguous", reason: "conflicting_evidence" });
      if (route.kind !== "companion" || route.candidate.deviceId !== binding.deviceId ||
          route.candidate.target.attachment.platform !== "windows") return unavailable();
      // The old identity is obtained only from the selected companion's
      // validated receipt store. Never accept a historical ID or a digest
      // from public arguments, and never forward the internal response.
      const reply = await this.relayAuthenticatedRequestTo(request, JSON.stringify({
        jsonrpc: "2.0", id: "edge-receipt-origin-" + crypto.randomUUID(), method: "tools/call",
        params: { name: COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, arguments: { workspaceId } },
      }), {
        subject: "receipt-origin:" + userId, scopes: [COMPANION_RECEIPT_ORIGIN_SCOPE], ownerScope: "owner", userId,
      }, route.candidate.target.webSocket, COMPANION_PROTOCOL_VERSION);
      const probe = parseReceiptOriginProbe(await readMcpStructuredContent(reply));
      if (!probe || probe.state === "unavailable") return unavailable();
      if (probe.state !== "candidate") return safe({ status: "insufficient", reason: probe.state });
      if (!receiptOriginRepositoryMatches(binding.repository.remoteUrls, probe.canonicalRepository)) return unresolved();
      const result = await new CloudAuditStore(this.ctx.storage).verifyLegacyReceiptOrigin(userId, binding.deviceId, probe);
      // Re-check owner, materialization and connection after the read; a
      // historical match must not be assigned to a remapped current workspace.
      const after = await readBinding();
      const currentRoute = select();
      if (!after || after.deviceId !== binding.deviceId || after.material.id !== binding.material.id ||
          after.material.path !== binding.material.path ||
          after.material.updatedAt !== binding.material.updatedAt ||
          JSON.stringify(after.repository.remoteUrls) !== JSON.stringify(binding.repository.remoteUrls) ||
          currentRoute.kind !== "companion" ||
          currentRoute.candidate.target.webSocket !== route.candidate.target.webSocket ||
          currentRoute.candidate.deviceId !== binding.deviceId) return unresolved();
      return safe(result);
    } catch { return unavailable(); }
  }

  /** Private read port for a previously acquired, independently approved hold. */
  private async verifyReceiptAdmission(request: Request, principal: AuthenticatedEdgePrincipal, input: ReceiptAdmissionSources) {
    return verifyHeldReceiptSources(principal, input, {
      signal: request.signal,
      readHeldInventory: async (userId, expected) => {
        const state = await this.accountStore.inspectReceiptAdmission(userId, expected.repositoryId, expected.operationId, expected.inventoryRevision);
        return state?.phase === "held" ? state.inventory : null;
      },
      observe: (source, expected) => this.verifyReceiptFence(request, principal, {
        repositoryId: expected.repositoryId, operationId: expected.operationId, inventoryRevision: expected.inventoryRevision, ...source,
      }),
    });
  }

  /** Not exposed through the public MCP dispatcher. The admission authority
   * must invoke this with its authenticated principal and approved revision. */
  private async verifyReceiptFence(
    request: Request,
    principal: AuthenticatedEdgePrincipal,
    input: { repositoryId: string; operationId: string; materializationId: string; inventoryRevision: string; digest: string },
  ) {
    return verifyRegisteredReceiptFence<WebSocket>(principal, input, this.receiptReadPorts(request, principal, input));
  }

  private async readReceiptSnapshotPage(request: Request, principal: AuthenticatedEdgePrincipal, input: ReceiptSnapshotPageRequest) {
    return readRegisteredReceiptSnapshotPage<WebSocket>(principal, input, this.receiptReadPorts(request, principal, input));
  }

  private receiptReadPorts(request: Request, principal: AuthenticatedEdgePrincipal,
    input: { repositoryId: string; operationId: string; inventoryRevision: string }) {
    const catalog = this.activeMcpCatalog;
    const valid = () => !this.contractReadbackRequired && catalog === this.activeMcpCatalog;
    return {
      signal: request.signal,
      readInventory: async (userId: string, repositoryId: string) => {
        const state = await this.accountStore.inspectReceiptAdmission(userId, repositoryId, input.operationId, input.inventoryRevision);
        return state?.phase === "held" ? state.inventory : null;
      },
      selectRoute: async (userId: string, item: StoredMaterialization) => {
        const primaryIds = await this.ensurePrimaryWorkspaceIds(request, principal);
        if (!primaryIds || !valid()) return null;
        const selected = selectWorkspaceRuntime(this.getCompanionRouteCandidates(userId), item.workspaceId, primaryIds);
        if (item.deviceId) {
          if (selected.kind !== "companion" || selected.candidate.deviceId !== item.deviceId) return null;
          const { webSocket, attachment } = selected.candidate.target;
          if (attachment.platform !== item.platform || !(attachment.workspaces ?? [])
            .some(workspace => workspace.workspaceId === item.workspaceId && workspace.enabled && workspace.workspaceKind === "repository")) return null;
          return { target: webSocket, hostId: item.deviceId, platform: item.platform };
        }
        if (selected.kind !== "primary" || item.platform !== "linux" || !item.runtimeId ||
            await this.ctx.storage.get<string>(PRIMARY_RUNTIME_ID_STORAGE_KEY) !== item.runtimeId) return null;
        const socket = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
        const attachment = socket && this.readConnectorAttachment(socket);
        if (!socket || !attachment?.runtime || !attachment.connectionGeneration) return null;
        return { target: socket, hostId: item.runtimeId, platform: item.platform, generation: attachment.connectionGeneration };
      },
      relay: (socket: WebSocket, scopedPrincipal: AuthenticatedEdgePrincipal, body: string) => {
        if (!valid()) return Promise.resolve(new Response(null, { status: 503 }));
        const companion = this.readCompanionAttachment(socket);
        if (!companion && (!this.readConnectorAttachment(socket) || socket !== this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION))) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        return this.relayAuthenticatedRequestTo(request, body, scopedPrincipal, socket,
          companion ? COMPANION_PROTOCOL_VERSION : EDGE_PROTOCOL_VERSION);
      },
    };
  }

  private async tryRelayCompanionMcpRequest(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal,
    unavailableResponse?: () => Response,
  ): Promise<Response | null> {
    const invocation = readMcpToolInvocation(body);
    if (!invocation) return null;
    if (invocation.name === "git_receipt_origin") {
      return this.handleGitReceiptOrigin(request, body, principal, invocation.arguments);
    }
    if (invocation.name === "credential_qualification") {
      return this.handleCredentialQualificationTool(request, body, principal, invocation.arguments);
    }
    if (invocation.name === "remote_host_enrollment" &&
        ["provision_credentials", "status_credential_key", "activate_credentials"].includes(String(invocation.arguments.action))) {
      return this.handleNativeCredentialEnrollment(request, body, principal, invocation.arguments);
    }
    if (invocation.name === "remote_host_enrollment" &&
        ["inspect_receipt_rehearsal_approval", "authorize_receipt_rehearsal", "inspect_receipt_reconciliation", "authorize_receipt_reconciliation", "inspect_runtime_maintenance_approval", "authorize_runtime_maintenance"].includes(String(invocation.arguments.action))) {
      const { ownerId, repositoryId, materializationId } = invocation.arguments;
      if (principal.ownerScope !== "owner" || !principal.userId || principal.userId !== ownerId ||
          !parseAuthenticatedEdgePrincipal(principal) || typeof repositoryId !== "string" ||
          typeof materializationId !== "string") {
        return mcpToolError(body, "PERMISSION_DENIED", "Host approval requires an authenticated repository owner.");
      }
      const access = await this.accountStore.getRepositoryForUser(principal.userId, repositoryId);
      if (!access || access.role !== "owner" || access.repository.ownerUserId !== principal.userId ||
          !receiptOriginRepositoryMatches(access.repository.remoteUrls, "ifael/mcp-access-stack")) {
        return mcpToolError(body, "PERMISSION_DENIED", "Host approval requires ownership of the canonical repository.");
      }
      const materials = (await this.accountStore.listMaterializations(principal.userId, repositoryId))
        .filter(material => material.userId === principal.userId && material.repositoryId === repositoryId &&
          material.workspaceId === "mcp-access-stack" && material.platform === "linux" && !material.deviceId &&
          material.path === "/srv/mcp-access-stack");
      if (materials.length !== 1 || materials[0]?.id !== materializationId) {
        return mcpToolError(body, "PERMISSION_DENIED", "Host approval requires the current canonical Oracle materialization.");
      }
    }

    // Disaster recovery is deliberately read-only and served by Edge, not Oracle.
    // The archive cannot be exported by repository editors or viewers.
    if(invocation.name==="memory_recovery_export"){
      const refusal=await authorizeCentralMemory(
        "memory_recovery_export",invocation.arguments,principal.userId,
        (userId,repositoryId)=>this.accountStore.getRepositoryForUser(userId,repositoryId),
      );
      if(refusal)return mcpToolError(body,refusal,"Recovery requires repository ownership.");
      // authorizeCentralMemory established the user and nonblank repository.
      const ownerId=principal.userId!;
      const repositoryId=invocation.arguments.repositoryId as string;
      const kind=invocation.arguments.kind;
      if(kind!=="legacy"&&kind!=="events")return mcpToolError(body,"INVALID_ARGUMENT","Invalid archive kind.");
      const args=invocation.arguments;
      if((args.surface!==undefined&&args.surface!=="oracle"&&args.surface!=="windows")||
        (args.filename!==undefined&&typeof args.filename!=="string")||
        (args.offset!==undefined&&(!Number.isSafeInteger(args.offset)||Number(args.offset)<0))||
        (args.maxChars!==undefined&&(!Number.isSafeInteger(args.maxChars)||Number(args.maxChars)<1))||
        (args.limit!==undefined&&(!Number.isSafeInteger(args.limit)||Number(args.limit)<1))){
        return mcpToolError(body,"INVALID_ARGUMENT","Invalid recovery parameters.");
      }
      try{
        const result=await exportCentralMemoryRecovery(
          this.ctx.storage,ownerId,repositoryId,{
            kind,
            ...(typeof args.surface==="string"?{surface:args.surface as "oracle"|"windows"}:{}),
            ...(typeof args.filename==="string"?{filename:args.filename}:{}),
            ...(typeof args.offset==="number"?{offset:args.offset}:{}),
            ...(typeof args.maxChars==="number"?{maxChars:args.maxChars}:{}),
            ...(typeof args.limit==="number"?{limit:args.limit}:{}),
          },
        );
        return mcpToolSuccess(body,result);
      }catch{
        return mcpToolError(body,"MEMORY_RECOVERY_UNAVAILABLE","Verified off-host archive unavailable.");
      }
    }

    // Central memory has one Oracle authority and the Edge owns repository ACLs.
    if (invocation.name === "memory_context" || invocation.name === "memory_update") {
      const refusal = await authorizeCentralMemory(
        invocation.name,
        invocation.arguments,
        principal.userId,
        (userId,repositoryId) => this.accountStore.getRepositoryForUser(userId,repositoryId),
      );
      if (refusal) return mcpToolError(body, refusal, "Central memory access denied.");
      if(invocation.name==="memory_update"&&invocation.arguments.action==="activate_legacy"){
        try{
          const userId=principal.userId!;
          const repositoryId=invocation.arguments.repositoryId as string;
          await verifyLegacyCutoverRecovery(
            this.ctx.storage,userId,repositoryId,
            invocation.arguments.importHash as string,
            invocation.arguments.archiveDigest as string,
          );
        }catch{
          return mcpToolError(body,"MEMORY_CUTOVER_PRECHECK_FAILED",
            "Verified off-host archive or recovery ledger is incomplete.");
        }
      }
      return null; // Never select a companion for memory.
    }

    if (COMPANION_LOCAL_REPOSITORY_TOOLS.has(invocation.name) && !principal.userId) {
      return mcpToolError(body, "IDENTITY_REQUIRED", "Individual MCP V3 identity is required for local repository operations.");
    }

    if (invocation.name === "list_workspaces" && principal.userId) {
      const companions = this.getReadyCompanionsForUser(principal.userId);
      if (companions.length === 0) return null;
      return this.relayAggregatedWorkspaceList(request, body, principal, unavailableResponse);
    }

    if (!principal.userId) return null;

    if (invocation.name.startsWith("browser_")) {
      return this.tryRelayBrowserTool(
        request,
        body,
        { ...principal, userId: principal.userId },
        invocation,
        unavailableResponse,
      );
    }

    if (invocation.name === "import_repositories") {
      return this.importRepositoriesOnCompanion(
        request,
        body,
        { ...principal, userId: principal.userId },
        invocation,
      );
    }

    if (invocation.name === "relocate_repository_materialization") {
      return this.relocateRepositoryOnCompanion(
        request, body, { ...principal, userId: principal.userId }, invocation,
      );
    }

    if (invocation.name === "materialize_repository") {
      if (invocation.arguments.adoptExisting !== undefined) {
        return this.adoptPrimaryCheckout(request, body, { ...principal, userId: principal.userId }, invocation.arguments);
      }
      const targetRuntime = typeof invocation.arguments.targetRuntime === "string"
        ? invocation.arguments.targetRuntime
        : undefined;
      const requestedDeviceId = typeof invocation.arguments.deviceId === "string"
        ? invocation.arguments.deviceId
        : undefined;
      if (targetRuntime === "remote") {
        if (requestedDeviceId) {
          return mcpToolError(
            body,
            "RUNTIME_SELECTION_CONFLICT",
            "deviceId cannot be combined with targetRuntime=remote.",
          );
        }
        return this.materializeRepositoryOnPrimary(
          request,
          body,
          { ...principal, userId: principal.userId },
          invocation,
        );
      }
      if (targetRuntime !== undefined && targetRuntime !== "companion") {
        return mcpToolError(body, "INVALID_ARGUMENT", "targetRuntime is invalid.");
      }
      return this.materializeRepositoryOnCompanion(
        request,
        body,
        { ...principal, userId: principal.userId },
        invocation,
      );
    }

    if (COMPANION_LOCAL_REPOSITORY_TOOLS.has(invocation.name)) {
      if (invocation.name === "sync_repository") {
        const repositoryId = typeof invocation.arguments.repositoryId === "string"
          ? invocation.arguments.repositoryId
          : "";
        if (!repositoryId || !(await this.accountStore.getRepositoryForUser(principal.userId, repositoryId))) {
          return mcpToolError(body, "REPOSITORY_NOT_FOUND", "Repository is not available to this user.");
        }
      }

      const requestedDeviceId = typeof invocation.arguments.deviceId === "string"
        ? invocation.arguments.deviceId
        : undefined;
      const selection = selectCompanionDevice(
        this.getCompanionRouteCandidates(principal.userId),
        requestedDeviceId,
      );
      if (selection.kind === "none") {
        return mcpToolError(body, "AGENT_UNAVAILABLE", "No authorized MCP V3 local runtime is online for this repository operation.");
      }
      if (selection.kind === "ambiguous") {
        return mcpToolError(body, "DEVICE_SELECTION_REQUIRED", "More than one MCP V3 device is online; choose a deviceId.");
      }
      return this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(body),
        principal,
        selection.candidate.target.webSocket,
        COMPANION_PROTOCOL_VERSION,
        unavailableResponse,
      );
    }

    const workspaceId = typeof invocation.arguments.workspaceId === "string"
      ? invocation.arguments.workspaceId
      : undefined;
    if (!workspaceId) return null;

    const routeCandidates = this.getCompanionRouteCandidates(principal.userId);
    if (!routeCandidates.some((candidate) => candidate.workspaceIds.includes(workspaceId))) {
      return await this.isOfflineDeviceWorkspace(principal.userId, workspaceId)
        ? mcpToolError(body, "AGENT_UNAVAILABLE",
          "No ready MCP V3 device can serve this registered workspace. The workspace operation was not dispatched.")
        : null;
    }

    const primaryIds = await this.ensurePrimaryWorkspaceIds(request, principal);
    if (primaryIds === null) {
      return mcpToolError(body, "WORKSPACE_ROUTE_UNRESOLVED", "Primary workspace ownership could not be verified.");
    }
    const route = selectWorkspaceRuntime(routeCandidates, workspaceId, primaryIds);
    if (route.kind === "collision") {
      return mcpToolError(body, "WORKSPACE_ID_COLLISION", "workspaceId is announced by more than one execution runtime.");
    }
    if (route.kind !== "companion") return null;

    return this.relayAuthenticatedRequestTo(
      request,
      JSON.stringify(body),
      principal,
      route.candidate.target.webSocket,
      COMPANION_PROTOCOL_VERSION,
      unavailableResponse,
    );
  }

  private async tryRelayBrowserTool(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal & { userId: string },
    invocation: { id: string | number | null; name: string; arguments: Record<string, unknown> },
    unavailableResponse?: () => Response,
  ): Promise<Response | null> {
    const requestedDeviceId = typeof invocation.arguments.deviceId === "string"
      ? invocation.arguments.deviceId
      : undefined;
    const requestedRuntimeId = typeof invocation.arguments.runtimeId === "string"
      ? invocation.arguments.runtimeId
      : undefined;
    const tabId = typeof invocation.arguments.tabId === "string"
      ? invocation.arguments.tabId
      : undefined;
    const auxiliarySlot = readBrowserOnlyEnrollmentSlotPolicy(this.edgeEnv);
    const explicitAuxiliary = auxiliarySlot?.runtimeId !== undefined && requestedRuntimeId === auxiliarySlot.runtimeId;
    const auxiliaryRefRequested = tabId !== undefined && isNativeBrowserTabRef(tabId);
    if (auxiliaryRefRequested && (invocation.name === "browser_open" || invocation.name === "browser_tabs" ||
        invocation.name === "browser_finish_task")) {
      return mcpToolError(body, "INVALID_ARGUMENT", "This browser operation takes a task context, not a tab reference.");
    }
    const auxiliaryRef = tabId && auxiliaryRefRequested && principal.ownerScope === "owner"
      ? await this.ctx.storage.transaction(tx => readNativeBrowserTabRef(tx, principal.userId, tabId)).catch(() => null)
      : null;
    if (auxiliaryRefRequested && (!auxiliaryRef || auxiliaryRef.runtimeId !== auxiliarySlot?.runtimeId ||
        typeof invocation.arguments.taskId === "string" && invocation.arguments.taskId !== auxiliaryRef.taskId)) {
      return mcpToolError(body, "BROWSER_SESSION_STALE", "The bound cloud-browser tab is unavailable. No operation was dispatched.");
    }
    // An omitted taskId is scoped to the originating conversation, never to
    // the owner or the currently focused Chrome window. Explicit task IDs
    // remain independent and remote/managed browser semantics are unchanged.
    const conversationTaskId = invocation.arguments.taskId === undefined &&
        (requestedRuntimeId === undefined || explicitAuxiliary) &&
        (invocation.arguments.browserMode === undefined || invocation.arguments.browserMode === "personal") &&
        (invocation.name === "browser_open" || invocation.name === "browser_finish_task")
      ? await personalBrowserSessionTaskId(request, body, principal.userId,
        explicitAuxiliary ? auxiliarySlot?.runtimeId : undefined)
      : undefined;
    // A new unbound native open may create its own task even when the
    // caller has no conversation metadata. Discovery never invents a task.
    const defaultTaskId = conversationTaskId ?? (explicitAuxiliary && invocation.name === "browser_open" &&
      invocation.arguments.taskId === undefined ? "task-" + crypto.randomUUID() : undefined);
    const taskId = typeof invocation.arguments.taskId === "string"
      ? invocation.arguments.taskId
      : auxiliaryRef?.taskId ?? defaultTaskId;

    const affinityDeviceIds = new Set<string>();
    let affinityRuntime: BrowserRuntimeAffinity | undefined = auxiliaryRef ?? undefined;
    for (const [kind, id] of [["tab", tabId], ["task", taskId]] as const) {
      if (!id) continue;
      const [deviceId, storedRuntimeAffinity] = await Promise.all([
        this.ctx.storage.get<string>(browserAffinityKey(principal.userId, kind, id)),
        this.ctx.storage.get<unknown>(browserRuntimeAffinityKey(principal.userId, kind, id)),
      ]);
      if (deviceId) affinityDeviceIds.add(deviceId);
      const runtimeAffinity = readBrowserRuntimeAffinity(storedRuntimeAffinity);
      if (runtimeAffinity) {
        if (affinityRuntime &&
            (affinityRuntime.runtimeId !== runtimeAffinity.runtimeId ||
             affinityRuntime.browserEpoch !== runtimeAffinity.browserEpoch)) {
          return mcpToolError(
            body,
            "BROWSER_ROUTE_CONFLICT",
            "Browser tab/task affinity points to different MCP V3 remote Browser sessions.",
          );
        }
        affinityRuntime = runtimeAffinity;
      }
    }
    if (affinityDeviceIds.size > 1 ||
        (affinityDeviceIds.size > 0 && affinityRuntime !== undefined)) {
      return mcpToolError(
        body,
        "BROWSER_ROUTE_CONFLICT",
        "Browser tab/task affinity points to different MCP V3 runtimes.",
      );
    }

    const browserCompanions = this.getReadyCompanionsForUser(principal.userId)
      .filter(({ attachment }) => attachment.capabilities?.includes("browser"))
      .map(({ webSocket, attachment }) => ({
        target: { webSocket, attachment },
        deviceId: attachment.deviceId!,
        workspaceIds: (attachment.workspaces ?? []).map((workspace) => workspace.workspaceId),
      }));
    const remoteConnector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    const remoteAttachment = remoteConnector
      ? this.readConnectorAttachment(remoteConnector)
      : null;
    const wantsAuxiliary = auxiliarySlot !== null &&
      (explicitAuxiliary || affinityRuntime?.runtimeId === auxiliarySlot.runtimeId);
    const diagnostic: { stage: NativeOpenStage; reservation: NativeOpenReservation } =
      { stage: "route", reservation: "not-reserved" };
    const report: NativeOpenReport | undefined = explicitAuxiliary && invocation.name === "browser_open" &&
        principal.ownerScope === "owner" && auxiliarySlot?.ownerUserId === principal.userId
      ? (stage, reservation) => {
          diagnostic.stage = stage;
          if (reservation !== undefined) diagnostic.reservation = reservation;
        }
      : undefined;
    const diagnosticText = () => report === undefined ? "" :
      " VM2 stage=" + diagnostic.stage + ", request-reservation=" + diagnostic.reservation + ".";
    const lane = wantsAuxiliary ? this.#browserOnlyLane : undefined;
    const nativeOAuth = lane ? this.getControlRuntime().oauth : undefined;
    const explicitMemberOrigin = (invocation.name === "browser_open" || invocation.name === "browser_navigate")
      ? nativeMemberRequestedOrigin(invocation.arguments.url) : null;
    const canStartNative = auxiliarySlot !== null && explicitAuxiliary && invocation.name === "browser_open" && !tabId &&
      !affinityRuntime && !affinityDeviceIds.size && typeof invocation.arguments.url === "string" &&
      prepareNativeBrowserProviderRequest(body, auxiliarySlot.runtimeId, defaultTaskId) !== null;
    let nativeMemberActor: NativeMemberActor | undefined;
    const oauthCheck: { state: "unchecked" | "unverified" | "expiring" | "verified" } = { state: "unchecked" };
    const verifyNativeClient = nativeOAuth instanceof EdgeOwnerOAuth && lane
      ? (async (tx, expected) => {
          const proof = await nativeOAuth.authenticatePinnedBrowserOnlyClient(request, tx, expected, !!(explicitMemberOrigin || auxiliaryRef));
          nativeMemberActor = proof?.nativeMemberSession;
          oauthCheck.state = !proof || proof.subject !== principal.subject || proof.ownerUserId !== principal.userId
            ? "unverified" : proof.expiresAtMs - Date.now() < 60_000 ? "expiring" : "verified";
          // Match the existing member lifetime check before a cold open
          // can reserve a grant. The post-admission check still applies.
          if (canStartNative && explicitMemberOrigin && (oauthCheck.state !== "verified" || !nativeMemberActor)) {
            report?.(oauthCheck.state === "expiring" ? "oauth-expiring" :
              oauthCheck.state !== "verified" ? "oauth" : "membership");
            return null;
          }
          return proof;
        }) satisfies Parameters<typeof lane.authorizeNativeBrowserProvider>[4]
      : null;
    const auxiliary = wantsAuxiliary && principal.ownerScope === "owner" && auxiliarySlot.ownerUserId === principal.userId &&
      lane && verifyNativeClient
      ? await lane.describeNativeBrowserProvider(auxiliarySlot.runtimeId, canStartNative, principal, verifyNativeClient, report)
      : null;
    // An exact target is never handed to the primary/Companion if the native
    // policy or provider is absent or an old reference cannot be proved.
    if (wantsAuxiliary && !auxiliary) {
      return mcpToolError(body, "RUNTIME_UNAVAILABLE", "The authorized cloud browser provider is unavailable. No operation was dispatched." + diagnosticText());
    }
    const remoteRuntimeId = explicitAuxiliary && invocation.name === "browser_status"
      ? await this.ctx.storage.get<string>(PRIMARY_RUNTIME_ID_STORAGE_KEY) ?? ""
      : await this.getOrCreatePrimaryRuntimeId();
    const route = selectBrowserExecutionRoute({
      ...(requestedDeviceId === undefined ? {} : { requestedDeviceId }),
      ...(requestedRuntimeId === undefined ? {} : { requestedRuntimeId }),
      ...([...affinityDeviceIds][0] === undefined
        ? {}
        : { affinityDeviceId: [...affinityDeviceIds][0] }),
      ...(affinityRuntime === undefined ? {} : { affinityRuntime }),
      remote: {
        runtimeId: remoteRuntimeId,
        online: remoteConnector !== null,
        ...(remoteAttachment?.runtime?.browserEpoch === undefined
          ? {}
          : { browserEpoch: remoteAttachment.runtime.browserEpoch }),
      },
      companionDeviceIds: browserCompanions.map((candidate) => candidate.deviceId),
      ...(auxiliary === null ? {} : { auxiliary }),
    });
    if (route.kind === "error") {
      if (route.code === "AGENT_UNAVAILABLE" && explicitAuxiliary && auxiliary && !auxiliary.online && lane && verifyNativeClient &&
          (invocation.name === "browser_status" || invocation.name === "browser_open")) {
        if (invocation.name === "browser_status") {
          // Read the OAuth evidence after routing has refused this status
          // request. The returned routing facts cannot dispatch anything.
          await lane.describeNativeBrowserProvider(auxiliary.runtimeId, true, principal, verifyNativeClient);
        }
        const detail = invocation.name === "browser_open" && !canStartNative
          ? "The request is not an unbound public HTTPS open for this runtime."
          : oauthCheck.state === "unverified" ? "The current MCP session did not satisfy the pinned owner OAuth proof."
          : oauthCheck.state === "expiring" ? "The pinned owner OAuth session has less than 60 seconds remaining."
          : oauthCheck.state === "verified" ? "The pinned owner OAuth proof matched. Other launch conditions were not confirmed."
          : "A launch prerequisite prevented verification of the pinned owner OAuth client.";
        if (invocation.name === "browser_open" && !canStartNative) report?.("request");
        return mcpToolError(body, route.code, route.message + " " + detail + " No browser operation was dispatched." + diagnosticText());
      }
      return mcpToolError(body, route.code, route.message + diagnosticText());
    }
    if (route.kind === "auxiliary") {
      const denied = () => mcpToolError(body, "RUNTIME_UNAVAILABLE",
        "The authorized cloud browser provider is unavailable. Do not retry an unconfirmed action." + diagnosticText());
      const providerBody = auxiliaryRef && isRecord(body) && isRecord(body.params)
        ? { ...body, params: { ...body.params, arguments: { ...invocation.arguments, tabId: auxiliaryRef.nativeTabId } } }
        : body;
      report?.("request");
      if (!auxiliary || !lane || !verifyNativeClient ||
          prepareNativeBrowserProviderRequest(providerBody, auxiliary.runtimeId, defaultTaskId) === null ||
          (tabId !== undefined && !auxiliaryRef) ||
          ((invocation.name === "browser_open" || invocation.name === "browser_finish_task") && !taskId) ||
          (invocation.name === "browser_finish_task" && !affinityRuntime)) return denied();
      const requestedSession = request.headers.get("mcp-session-id");
      if (requestedSession !== null && !/^[\x21-\x7e]{1,256}$/u.test(requestedSession)) {
        report?.("session-id");
        return denied();
      }
      report?.("provider-check");
      const target = await lane.authorizeNativeBrowserProvider(auxiliary.runtimeId, route.state === "start",
        request.signal, principal, verifyNativeClient, report);
      if (!target || request.signal.aborted) return denied();
      // A selector and frame arrival are not authority. Admission uses the
      // current authenticated native owner request and its actual tab effect.
      const conversation = await personalBrowserSessionTaskId(request, body, principal.userId, target.runtimeId);
      const memberSession = conversation ?? taskId;
      const matchedSession = (auxiliaryRef || invocation.name === "browser_finish_task" || invocation.name === "browser_tabs")
        ? await this.ctx.storage.transaction(tx => this.#nativeBrowserMembers.readBoundNativeSession(tx,target.socket,principal.userId,{
            ...(auxiliaryRef ? {alias:auxiliaryRef.alias} : {}), ...(taskId ? {taskId} : {}),
            ...(conversation ? {session:conversation} : {}),
          })).catch(() => null) : null;
      if ((auxiliaryRef || invocation.name === "browser_finish_task") && !matchedSession) return denied();
      // A tab-addressed action can only use its already-held server session.
      // Opening/discovery can establish its own ordinary native conversation.
      const relaySession = matchedSession ?? requestedSession ?? memberSession ?? "native-discovery-" + crypto.randomUUID();
      let observedMember: NativeMemberObservation | undefined, observedViewer: ViewerObservation | undefined;
      const nativeCapture: NativeMemberCapture | undefined = explicitMemberOrigin && taskId && memberSession
        ? { expected: { taskId, origin: explicitMemberOrigin, ...(auxiliaryRef ? {nativeTabId: auxiliaryRef.nativeTabId} : {}) },
            complete: (member,viewer) => { observedMember = member; observedViewer = viewer; } } : undefined;
      if (explicitMemberOrigin && (!nativeCapture || !nativeMemberActor ||
          nativeMemberActor.expiresAtMs - Date.now() < 60_000)) {
        report?.(nativeMemberActor && nativeMemberActor.expiresAtMs - Date.now() < 60_000 ? "oauth-expiring" : "membership");
        return denied();
      }
      if (auxiliaryRef && memberSession && nativeMemberActor && invocation.name !== "browser_close_tab") {
        await this.#nativeBrowserMembers.refreshActor(target.socket, principal.userId, auxiliaryRef.alias,
          memberSession, nativeMemberActor, request.signal);
      }
      report?.("browser-result");
      const response = await runNativeBrowserProvider({
        body: providerBody, target, runtimeId: auxiliary.runtimeId,
        ...(affinityRuntime ? { browserEpoch: affinityRuntime.browserEpoch } : {}),
        ...(defaultTaskId ? { defaultTaskId } : {}),
        signal: request.signal,
        send: async wire => {
          if (tabId && auxiliaryRef) {
            const ref = await this.ctx.storage.transaction(tx => readNativeBrowserTabRef(tx, principal.userId, tabId));
            if (!ref || ref.runtimeId !== target.runtimeId || ref.browserEpoch !== target.browserEpoch ||
                ref.nativeTabId !== auxiliaryRef.nativeTabId || ref.taskId !== auxiliaryRef.taskId ||
                !await target.check()) return denied();
          }
          return this.relayAuthenticatedRequestTo(request, wire, principal, target.socket,
            EDGE_PROTOCOL_VERSION, denied, EDGE_RELAY_TIMEOUT_MS,
            { internalSessionId: relaySession, ...(nativeCapture ? {memberCapture:nativeCapture} : {}) });
        },
      });
      if (!response || !await target.check()) return denied();
      if (!response.ok) return response;
      const rpc: unknown = await response.clone().json().catch(() => null);
      if (!isRecord(rpc) || !isRecord(rpc.result)) return denied();
      if (rpc.result.isError === true) return await target.check() ? response : denied();
      const translated = await this.ctx.storage.transaction(async tx => {
        if (invocation.name === "browser_open" && taskId &&
            await tx.get(browserAffinityKey(principal.userId, "task", taskId)) !== undefined) return null;
        const projected = await projectNativeBrowserProviderResult(tx, rpc, {
          owner: principal.userId, operation: invocation.name,
          binding: { version: 3, runtimeId: target.runtimeId, browserEpoch: target.browserEpoch },
          ...(taskId ? { taskId } : {}),
          ...(auxiliaryRef ? { selected: auxiliaryRef } : {}),
          live: () => !request.signal.aborted && lane.isNativeBrowserProviderSocket(target.socket) &&
            target.socket.readyState === 1,
        });
        if (!projected) return null;
        const projectedResult = projected.result;
        const source = isRecord(projectedResult) ? projectedResult.structuredContent : null;
        const closed = isRecord(source) && source.completed === true
          ? invocation.name === "browser_close_tab" && auxiliaryRef ? [auxiliaryRef.alias]
            : invocation.name === "browser_finish_task" ? readClosedBrowserTabIds(source) : []
          : [];
        if (closed.length) await this.#nativeBrowserMembers.recordClosed(tx, target.socket, principal.userId, closed);
        if (!nativeCapture) return { projected, member: null, actor: undefined, closed };
        const alias = auxiliaryRef?.alias ?? (isRecord(source) && isRecord(source.tab) ? source.tab.tabId : null);
        const actor = nativeMemberActor;
        if (typeof alias !== "string" || !actor || !memberSession || !observedMember)
          throw Error("The native browser did not confirm the authorized member");
        const member = await this.#nativeBrowserMembers.admit(tx, target.socket, alias, memberSession, actor, observedMember,
          request.signal);
        if (!member) throw Error("The native browser member is not current");
        return { projected, member, actor, closed };
      }).catch(() => null);
      if (!translated || !await target.check() ||
          (translated.member && (!translated.actor ||
            !this.#nativeBrowserMembers.arm(translated.member, translated.actor, target.socket, relaySession)))) return denied();
      if (translated.closed.length) {
        this.#nativeBrowserMembers.forgetClosed(target.socket, principal.userId, translated.closed);
        this.#nativeViewerWire.forgetClosed(target.socket, principal.userId, translated.closed);
      }
      let result = translated.projected;
      if (translated.member && observedViewer &&
          await this.#nativeViewerWire.installOpened(observedViewer,principal.userId,translated.member.alias,invocation.name === "browser_open")) {
        if (invocation.name === "browser_open") {
          const targetReceipt = await this.#nativeViewerWire.readForOpen(target.socket,principal.userId,translated.member.alias);
          const viewerUrl = targetReceipt ? await this.getBrowserOnlyReadOnlyViewer()?.link(targetReceipt).catch(() => null) : null;
          const envelope = result.result;
          if (viewerUrl && isRecord(envelope) && isRecord(envelope.structuredContent) && isRecord(envelope.structuredContent.tab)) {
            result = { ...result, result: { ...envelope, structuredContent: { ...envelope.structuredContent,
              tab: { ...envelope.structuredContent.tab, viewerUrl } } } };
          }
        }
      }
      if (!await target.check()) return denied();
      return new Response(JSON.stringify(result), { status: response.status, headers: response.headers });
    }
    if (route.kind === "remote" || route.kind === "primary-default") {
      return null;
    }

    const selected = browserCompanions.find(
      (candidate) => candidate.deviceId === route.deviceId,
    );
    if (!selected) {
      return mcpToolError(
        body,
        "AGENT_UNAVAILABLE",
        "The MCP V3 device selected for this browser operation is not online.",
      );
    }
    const selectedDeviceId = selected.deviceId;
    const scopedBody = defaultTaskId && isRecord(body) && isRecord(body.params)
      ? { ...body, params: { ...body.params, arguments: { ...invocation.arguments, taskId: defaultTaskId } } }
      : body;
    const response = await this.relayAuthenticatedRequestTo(
      request,
      JSON.stringify(scopedBody),
      principal,
      selected.target.webSocket,
      COMPANION_PROTOCOL_VERSION,
      unavailableResponse,
    );

    const structured = await readMcpStructuredContent(response.clone());
    if (structured) {
      const affinities = collectBrowserAffinityIds(structured);
      const writes: Record<string, string> = {};
      for (const id of affinities.tabIds) {
        writes[browserAffinityKey(principal.userId, "tab", id)] =
          selectedDeviceId;
      }
      for (const id of affinities.taskIds) {
        writes[browserAffinityKey(principal.userId, "task", id)] =
          selectedDeviceId;
      }
      if (Object.keys(writes).length > 0) {
        await this.ctx.storage.put(writes);
      }

      if (invocation.name === "browser_close_tab" && tabId) {
        await this.ctx.storage.delete(
          browserAffinityKey(principal.userId, "tab", tabId),
        );
      }
      if (invocation.name === "browser_finish_task") {
        const finishedTaskId = typeof structured.taskId === "string"
          ? structured.taskId
          : taskId;
        const closedTabIds = readClosedBrowserTabIds(structured);
        await Promise.all([
          ...(finishedTaskId
            ? [this.ctx.storage.delete(
                browserAffinityKey(principal.userId, "task", finishedTaskId),
              )]
            : []),
          ...closedTabIds.map((closedTabId) =>
            this.ctx.storage.delete(
              browserAffinityKey(principal.userId, "tab", closedTabId),
            ),
          ),
        ]);
      }
    }
    if (selected.target.attachment.capabilities?.includes("browser-live-view-v1")) {
      return this.attachBrowserViewerLinks(response, {
        kind: "device",
        deviceId: selectedDeviceId,
      });
    }
    return response;
  }

  // The user's popup messages wait on their companion. Whatever answered this
  // call (the companion, the Oracle runtime or the Edge itself), they reach the
  // agent with its result. A call the companion answered already took its own,
  // so the Edge asks only while a companion still reports some waiting.
  private async attachPendingUserMessages(
    body: unknown,
    principal: AuthenticatedEdgePrincipal,
    response: Response,
    request?: Request,
  ): Promise<Response> {
    if (!principal.userId || !request) return response;
    const invocation = readMcpToolInvocation(body);
    if (invocation?.name === "browser_user_messages") return this.stampUserCard(invocation, principal.userId, response);
    if (!invocation || invocation.name === "browser_user_reply" ||
        invocation.name === "browser_progress_read" || invocation.name === "browser_user_card" ||
        invocation.name.startsWith(COMPANION_INTERNAL_TOOL_PREFIX)) return response;
    const holders = this.getReadyCompanionsForUser(principal.userId)
      .filter(({ attachment }) => (attachment.pendingUserMessages ?? 0) > 0);
    if (holders.length === 0) return response;
    // Take only when the notes can be added: a taken message counts as delivered.
    let result: unknown;
    try { result = await response.clone().json(); } catch { return response; }
    if (!isRecord(result) || !isRecord(result.result)) return response;
    const scope: Record<string, string> = {};
    for (const key of ["taskId", "tabId"] as const) {
      const value = invocation.arguments[key];
      if (typeof value === "string" && value.length > 0 && value.length <= 128) scope[key] = value;
    }
    // A card belongs to the ChatGPT session that created its progress plan.
    // Never let an unscoped tool from another conversation drain its message.
    const params = isRecord(body) && isRecord(body.params) ? body.params : {};
    const meta = isRecord(params._meta) ? params._meta : {};
    const rawSession = meta["openai/session"] ?? meta.sessionId;
    const session = typeof rawSession === "string" && rawSession.trim() && rawSession.length <= 200
      ? rawSession.trim() : undefined;
    // Tool arguments are not proof of conversation ownership. Only the server-side
    // association learned from ChatGPT session metadata may unlock a card message.
    const planId = await this.progressPlans.planForSession(principal.userId, session);
    if (planId) scope.planId = planId;
    const notices: string[] = [];
    for (const { webSocket } of holders) {
      try {
        const reply = await this.relayAuthenticatedRequestTo(
          request,
          JSON.stringify({
            jsonrpc: "2.0",
            id: `edge-user-messages-${crypto.randomUUID()}`,
            method: "tools/call",
            params: { name: COMPANION_INTERNAL_TAKE_USER_MESSAGES_TOOL, arguments: scope },
          }),
          principal,
          webSocket,
          COMPANION_PROTOCOL_VERSION,
          undefined,
          USER_MESSAGES_TAKE_TIMEOUT_MS,
        );
        const structured = await readMcpStructuredContent(reply);
        if (typeof structured?.notice === "string" && structured.notice) notices.push(structured.notice);
      } catch {
        // The messages stay on the companion for the next call.
      }
    }
    if (notices.length === 0) return response;
    const content = Array.isArray(result.result.content) ? result.result.content : [];
    // First, so a long result does not bury what the user asked.
    result.result.content = [...notices.map((text) => ({ type: "text", text })), ...content];
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.set("cache-control", "no-store");
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(result), { status: response.status, headers });
  }

  // The reply card says when it was shown: the cards of the same task shown before it fold into one line.
  private async stampUserCard(
    invocation: { arguments: Record<string, unknown> },
    userId: string,
    response: Response,
  ): Promise<Response> {
    if (!response.ok) return response;
    let result: unknown;
    try { result = await response.clone().json(); } catch { return response; }
    if (!isRecord(result) || !isRecord(result.result) || result.result.isError === true ||
        !isRecord(result.result.structuredContent)) return response;
    const taskId = typeof invocation.arguments.taskId === "string" ? invocation.arguments.taskId : undefined;
    result.result.structuredContent.shownAt = await this.progressPlans.noteUserCard(userId, taskId);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.set("cache-control", "no-store");
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(result), { status: response.status, headers });
  }

  private async attachBrowserViewerLinks(
    response: Response,
    source: BrowserViewerSource,
  ): Promise<Response> {
    if (!response.ok || !this.edgeEnv.MCP_PUBLIC_BASE_URL) return response;
    try {
      const body: unknown = await response.clone().json();
      if (addBrowserViewerLinks(
        body,
        this.edgeEnv.MCP_PUBLIC_BASE_URL,
        source,
      ) === 0) {
        return response;
      }
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.set("cache-control", "no-store");
      headers.set("content-type", "application/json; charset=utf-8");
      return new Response(JSON.stringify(body), {
        status: response.status,
        headers,
      });
    } catch {
      return response;
    }
  }

  private async recordPrimaryBrowserAffinity(
    userId: string,
    invocation: { id: string | number | null; name: string; arguments: Record<string, unknown> },
    response: Response,
  ): Promise<void> {
    const structured = await readMcpStructuredContent(response);
    if (!structured) return;
    const runtimeAffinity = await this.getCurrentPrimaryBrowserAffinity();
    if (!runtimeAffinity) return;
    const affinities = collectBrowserAffinityIds(structured);
    const writes: Record<string, BrowserRuntimeAffinity> = {};
    for (const id of affinities.tabIds) {
      writes[browserRuntimeAffinityKey(userId, "tab", id)] = runtimeAffinity;
    }
    for (const id of affinities.taskIds) {
      writes[browserRuntimeAffinityKey(userId, "task", id)] = runtimeAffinity;
    }
    if (Object.keys(writes).length > 0) {
      await this.ctx.storage.put(writes);
    }

    const tabId = typeof invocation.arguments.tabId === "string"
      ? invocation.arguments.tabId
      : undefined;
    const taskId = typeof invocation.arguments.taskId === "string"
      ? invocation.arguments.taskId
      : undefined;
    if (invocation.name === "browser_close_tab" && tabId) {
      await this.ctx.storage.delete(browserRuntimeAffinityKey(userId, "tab", tabId));
    }
    if (invocation.name === "browser_finish_task") {
      const finishedTaskId = typeof structured.taskId === "string"
        ? structured.taskId
        : taskId;
      const closedTabIds = readClosedBrowserTabIds(structured);
      await Promise.all([
        ...(finishedTaskId
          ? [this.ctx.storage.delete(
              browserRuntimeAffinityKey(userId, "task", finishedTaskId),
            )]
          : []),
        ...closedTabIds.map((closedTabId) =>
          this.ctx.storage.delete(
            browserRuntimeAffinityKey(userId, "tab", closedTabId),
          ),
        ),
      ]);
    }
  }

  private async importRepositoriesOnCompanion(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal & { userId: string },
    invocation: { id: string | number | null; name: string; arguments: Record<string, unknown> },
  ): Promise<Response> {
    const root = typeof invocation.arguments.root === "string"
      ? invocation.arguments.root
      : "";
    const paths = Array.isArray(invocation.arguments.paths) &&
      invocation.arguments.paths.every((value) => typeof value === "string")
      ? invocation.arguments.paths as string[]
      : null;
    const mode = invocation.arguments.mode === undefined
      ? "preserve-path"
      : invocation.arguments.mode;
    const requestedDeviceId = typeof invocation.arguments.deviceId === "string"
      ? invocation.arguments.deviceId
      : undefined;

    if (!root || !paths || paths.length === 0) {
      return mcpToolError(body, "INVALID_ARGUMENT", "root and at least one repository path are required.");
    }
    const selection = selectCompanionDevice(
      this.getCompanionRouteCandidates(principal.userId),
      requestedDeviceId,
    );
    if (selection.kind === "none") {
      return mcpToolError(body, "AGENT_UNAVAILABLE", "No authorized MCP V3 local runtime is online for repository import.");
    }
    if (selection.kind === "ambiguous") {
      return mcpToolError(body, "DEVICE_SELECTION_REQUIRED", "More than one MCP V3 device is online; choose a deviceId.");
    }

    const selected = selection.candidate.target;
    const deviceId = selection.candidate.deviceId;
    const primaryWorkspaceIds = await this.ensurePrimaryWorkspaceIds(request, principal);
    if (primaryWorkspaceIds === null) {
      return mcpToolError(
        body,
        "WORKSPACE_ROUTE_UNRESOLVED",
        "Primary workspace ownership could not be verified before repository import.",
      );
    }
    const reservedWorkspaceIds = new Set(primaryWorkspaceIds);
    for (const materialization of await this.listStoredMaterializations(principal.userId)) {
      if (materialization.deviceId !== deviceId) reservedWorkspaceIds.add(materialization.workspaceId);
    }
    for (const candidate of this.getCompanionRouteCandidates(principal.userId)) {
      if (candidate.deviceId === deviceId) continue;
      for (const workspaceId of candidate.workspaceIds) reservedWorkspaceIds.add(workspaceId);
    }

    const discoveryRequest = {
      jsonrpc: "2.0",
      id: `edge-import-discovery-${crypto.randomUUID()}`,
      method: "tools/call",
      params: {
        name: "discover_local_repositories",
        arguments: { root, maxDepth: 8 },
      },
    };

    const createdRepositoryIds: string[] = [];
    const bindings: InternalRepositoryBinding[] = [];
    const repositoryIds: string[] = [];
    const previousMaterializations = new Map<string, StoredMaterialization | null>();
    let cloudMaterializationsCommitted = false;
    try {
      const discoveryResponse = await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(discoveryRequest),
        principal,
        selected.webSocket,
        COMPANION_PROTOCOL_VERSION,
      );
      const discovered = await readDiscoveredRepositoriesResponse(discoveryResponse);
      if (!discovered) {
        throw new Error("Local repository discovery failed.");
      }

      const requestedKeys = paths.map((value) =>
        companionPathKey(value, selected.attachment.platform),
      );
      if (new Set(requestedKeys).size !== requestedKeys.length) {
        return mcpToolError(body, "INVALID_ARGUMENT", "Repository paths must be unique.");
      }

      const discoveredByPath = new Map(
        discovered.map((repository) => [
          companionPathKey(repository.path, selected.attachment.platform),
          repository,
        ]),
      );
      const selectedRepositories: DiscoveredRepositoryEntry[] = [];
      for (const key of requestedKeys) {
        const repository = discoveredByPath.get(key);
        if (!repository) {
          return mcpToolError(
            body,
            "REPOSITORY_NOT_FOUND",
            "One or more selected paths were not discovered as Git repositories under the supplied root.",
          );
        }
        selectedRepositories.push(repository);
      }

      const cloudRepositories = await this.accountStore.listRepositories(principal.userId);
      const usedNames = new Set(
        cloudRepositories.map(({ repository }) => normalizedRepositoryDisplayName(repository.name)),
      );
      const allocatedWorkspaceIds = new Set(reservedWorkspaceIds);
      for (const discoveredRepository of selectedRepositories) {
        const existingPath = await this.accountStore.findMaterializationByDevicePath(
          principal.userId,
          deviceId,
          discoveredRepository.path,
        );
        const requestedWorkspaceId = existingPath?.materialization.workspaceId ??
          discoveredRepository.workspaceId;
        const workspaceId = selectAvailableCompanionWorkspaceId(
          requestedWorkspaceId,
          companionPathKey(discoveredRepository.path, selected.attachment.platform),
          allocatedWorkspaceIds,
        );
        allocatedWorkspaceIds.add(workspaceId);

        if (existingPath) {
          repositoryIds.push(existingPath.repository.id);
          bindings.push({
            repositoryId: existingPath.repository.id,
            name: existingPath.repository.name,
            path: discoveredRepository.path,
            workspaceId,
            remoteUrls: discoveredRepository.remoteUrls,
            managed: false,
          });
          continue;
        }

        const remoteMatches = discoveredRepository.remoteUrls.length === 0
          ? []
          : cloudRepositories.filter(({ repository }) =>
              (repository.remoteUrls ?? []).some((remote) =>
                discoveredRepository.remoteUrls.includes(remote),
              ),
            );
        if (remoteMatches.length > 1) {
          throw new Error("More than one cloud repository matches the discovered Git remote.");
        }

        let repository = remoteMatches[0]?.repository;
        if (!repository) {
          const name = nextAvailableRepositoryName(discoveredRepository.name, usedNames);
          repository = await this.accountStore.createRepository(
            principal.userId,
            name,
            discoveredRepository.remoteUrls,
          );
          createdRepositoryIds.push(repository.id);
          cloudRepositories.push({ repository, role: "owner" });
          usedNames.add(normalizedRepositoryDisplayName(repository.name));
        }

        repositoryIds.push(repository.id);
        bindings.push({
          repositoryId: repository.id,
          name: repository.name,
          path: discoveredRepository.path,
          workspaceId,
          remoteUrls: discoveredRepository.remoteUrls,
          managed: false,
        });
      }

      const prepareRequest = {
        jsonrpc: "2.0",
        id: `edge-import-prepare-${crypto.randomUUID()}`,
        method: "tools/call",
        params: {
          name: COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL,
          arguments: { bindings, dryRun: true, mode },
        },
      };
      const prepareResponse = await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(prepareRequest),
        principal,
        selected.webSocket,
        COMPANION_PROTOCOL_VERSION,
      );
      const prepared = await readInternalBindingsResponse(prepareResponse);
      if (!prepared || prepared.length !== bindings.length) {
        throw new Error("Local repository binding validation failed.");
      }

      const canonicalBindings = bindings.map((binding, index) => {
        const validated = prepared[index];
        if (!validated ||
            validated.repositoryId !== binding.repositoryId ||
            companionPathKey(validated.path, selected.attachment.platform) !==
              companionPathKey(binding.path, selected.attachment.platform)) {
          throw new Error("Local repository binding validation did not match the requested repositories.");
        }
        return {
          ...binding,
          path: validated.path,
          workspaceId: validated.workspaceId,
        };
      });
      bindings.splice(0, bindings.length, ...canonicalBindings);

      for (const binding of canonicalBindings) {
        const currentByPath = await this.accountStore.findMaterializationByDevicePath(
          principal.userId,
          deviceId,
          binding.path,
        );
        const currentByWorkspace = (await this.accountStore.listMaterializations(
          principal.userId,
          binding.repositoryId,
        )).find((value) =>
          value.deviceId === deviceId &&
          value.workspaceId === binding.workspaceId
        ) ?? null;
        previousMaterializations.set(
          companionPathKey(binding.path, selected.attachment.platform),
          currentByPath?.materialization ?? currentByWorkspace,
        );
      }

      await this.ctx.storage.transaction(async (transaction) => {
        const transactionalStore = new EdgeAccountStore(transaction);
        for (const binding of canonicalBindings) {
          const key = companionPathKey(binding.path, selected.attachment.platform);
          const previous = previousMaterializations.get(key) ?? null;
          await transactionalStore.upsertMaterialization(
            principal.userId,
            deviceId,
            {
              ...(previous ? { id: previous.id } : {}),
              repositoryId: binding.repositoryId,
              workspaceId: binding.workspaceId,
              path: binding.path,
              platform: selected.attachment.platform ?? "unknown",
            },
          );
        }
      });
      cloudMaterializationsCommitted = true;

      const repositories = [];
      for (const repositoryId of repositoryIds) {
        const details = await this.repositoryControlPlane.readRepositoryDetails(
          principal.userId,
          repositoryId,
        );
        if (!details) throw new Error("Imported repository details became unavailable.");
        repositories.push(details);
      }

      const bindRequest = {
        jsonrpc: "2.0",
        id: `edge-import-bind-${crypto.randomUUID()}`,
        method: "tools/call",
        params: {
          name: COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL,
          arguments: { bindings, dryRun: false, mode },
        },
      };
      const bindResponse = await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(bindRequest),
        principal,
        selected.webSocket,
        COMPANION_PROTOCOL_VERSION,
      );
      const bound = await readInternalBindingsResponse(bindResponse);
      if (!bound || bound.length !== canonicalBindings.length) {
        throw new Error("Local repository binding failed.");
      }
      for (let index = 0; index < canonicalBindings.length; index += 1) {
        const expected = canonicalBindings[index]!;
        const actual = bound[index]!;
        if (actual.repositoryId !== expected.repositoryId ||
            actual.workspaceId !== expected.workspaceId ||
            companionPathKey(actual.path, selected.attachment.platform) !==
              companionPathKey(expected.path, selected.attachment.platform)) {
          throw new Error("Local repository binding response changed after validation.");
        }
      }

      return mcpToolSuccess(body, { repositories });
    } catch (error) {
      const rollbackFailures: string[] = [];
      if (cloudMaterializationsCommitted) {
        try {
          await this.ctx.storage.transaction(async (transaction) => {
            const transactionalStore = new EdgeAccountStore(transaction);
            for (const binding of bindings) {
              const key = companionPathKey(binding.path, selected.attachment.platform);
              const previous = previousMaterializations.get(key) ?? null;
              const current = (await transactionalStore.listMaterializations(
                principal.userId,
                binding.repositoryId,
              )).find((value) =>
                value.deviceId === deviceId &&
                value.workspaceId === binding.workspaceId
              );
              if (current && (!previous || current.id !== previous.id)) {
                const removed = await transactionalStore.deleteMaterialization(
                  principal.userId,
                  binding.repositoryId,
                  current.id,
                );
                if (!removed) {
                  throw new Error(
                    `Materialization rollback failed for ${binding.repositoryId}/${binding.workspaceId}.`,
                  );
                }
              }
              if (previous) {
                await transactionalStore.upsertMaterialization(
                  principal.userId,
                  deviceId,
                  {
                    id: previous.id,
                    repositoryId: previous.repositoryId,
                    workspaceId: previous.workspaceId,
                    path: previous.path,
                    platform: previous.platform,
                  },
                );
              }
            }
          });
        } catch (rollbackError) {
          rollbackFailures.push(
            rollbackError instanceof Error
              ? rollbackError.message
              : "Cloud materialization rollback failed.",
          );
        }
      }
      for (const repositoryId of createdRepositoryIds.reverse()) {
        try {
          const removed = await this.accountStore.deleteOwnedRepositoryIfUnmaterialized(
            principal.userId,
            repositoryId,
          );
          if (!removed) {
            rollbackFailures.push(
              `New repository cleanup failed for ${repositoryId}.`,
            );
          }
        } catch (cleanupError) {
          rollbackFailures.push(
            cleanupError instanceof Error
              ? cleanupError.message
              : `New repository cleanup failed for ${repositoryId}.`,
          );
        }
      }
      const originalMessage = error instanceof Error
        ? error.message
        : "Repository import failed.";
      if (rollbackFailures.length > 0) {
        return mcpToolError(
          body,
          "REPOSITORY_IMPORT_ROLLBACK_FAILED",
          `${originalMessage} Rollback failure: ${rollbackFailures.join(" | ")}`,
        );
      }
      return mcpToolError(
        body,
        "REPOSITORY_IMPORT_FAILED",
        originalMessage,
      );
    }
  }


  private async adoptPrimaryCheckout(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal & { userId: string },
    args: Record<string, unknown>,
  ): Promise<Response> {
    if (args.adoptExisting !== true || args.targetRuntime !== "remote" || typeof args.repositoryId !== "string" ||
        Object.keys(args).some(key => !["repositoryId", "targetRuntime", "adoptExisting"].includes(key))) {
      return mcpToolError(body, "INVALID_ARGUMENT", "Specify only the repository, remote runtime and adoption mode.");
    }
    const { userId } = principal;
    const { repositoryId } = args;
    const repository = await this.accountStore.primaryAdoptionRepository(userId, repositoryId);
    if (!repository?.remoteUrls?.length) {
      return mcpToolError(body, "PERMISSION_DENIED", "Canonical Oracle adoption requires the repository owner.");
    }
    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) return mcpToolError(body, "AGENT_UNAVAILABLE", "The primary workspace is offline.");
    try {
      const observation = await readInternalMaterializationResponse(await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify({
          jsonrpc: "2.0",
          id: "edge-primary-adoption-" + crypto.randomUUID(),
          method: "tools/call",
          params: {
            name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
            arguments: { repositoryId, name: repository.name, remoteUrls: repository.remoteUrls,
              workspaceId: "mcp-access-stack", dryRun: true, adoptExisting: true },
          },
        }),
        principal,
        connector,
        EDGE_PROTOCOL_VERSION,
      ));
      if (!observation || observation.repositoryId !== repositoryId ||
          observation.workspaceId !== "mcp-access-stack" || this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== connector) {
        return mcpToolError(body, "WORKSPACE_ROUTE_UNRESOLVED", "The configured Oracle checkout was not verified.");
      }

      const runtimeId = await this.getOrCreatePrimaryRuntimeId();
      const entry = await this.ctx.storage.transaction(async (transaction) => {
        if (await transaction.get(PRIMARY_RUNTIME_ID_STORAGE_KEY) !== runtimeId ||
            this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== connector) {
          throw new Error("The selected primary runtime changed.");
        }
        return new EdgeAccountStore(transaction).adoptPrimaryMaterialization(userId, runtimeId, repositoryId, observation.path);
      });
      const details = await this.repositoryControlPlane.readRepositoryDetails(userId, repositoryId);
      const materialization = details?.materializations.find(item => item.id === entry.id);
      if (!details || !materialization) throw new Error("The registered primary checkout could not be read.");
      return mcpToolSuccess(body, { repository: details, materialization });
    } catch {
      return mcpToolError(body, "REPOSITORY_MATERIALIZATION_FAILED", "The Oracle checkout binding could not be verified.");
    }
  }

  private async materializeRepositoryOnPrimary(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal & { userId: string },
    invocation: { id: string | number | null; name: string; arguments: Record<string, unknown> },
  ): Promise<Response> {
    const repositoryId = typeof invocation.arguments.repositoryId === "string"
      ? invocation.arguments.repositoryId
      : "";
    const targetName = typeof invocation.arguments.targetName === "string"
      ? invocation.arguments.targetName.trim()
      : undefined;
    if (!repositoryId) {
      return mcpToolError(body, "INVALID_ARGUMENT", "repositoryId is required.");
    }

    const access = await this.accountStore.getRepositoryForUser(
      principal.userId,
      repositoryId,
    );
    if (!access) {
      return mcpToolError(
        body,
        "REPOSITORY_NOT_FOUND",
        "Repository is not available to this user.",
      );
    }
    const remoteUrls = access.repository.remoteUrls ?? [];
    if (remoteUrls.length === 0) {
      return mcpToolError(
        body,
        "REPOSITORY_REMOTE_REQUIRED",
        "Repository has no remote source that can be materialized on the remote runtime.",
      );
    }

    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) {
      return mcpToolError(
        body,
        "AGENT_UNAVAILABLE",
        "The MCP V3 remote runtime is not online for repository materialization.",
      );
    }

    const runtimeId = await this.getOrCreatePrimaryRuntimeId();
    const existingForRuntime = (await this.accountStore.listMaterializations(
      principal.userId,
      repositoryId,
    )).filter((value) => value.runtimeId === runtimeId);
    if (existingForRuntime.length > 1) {
      return mcpToolError(
        body,
        "MATERIALIZATION_AMBIGUOUS",
        "Repository has more than one materialization on the remote runtime.",
      );
    }
    const previous = existingForRuntime[0] ?? null;

    const primaryWorkspaceIds = await this.ensurePrimaryWorkspaceIds(request, principal);
    if (primaryWorkspaceIds === null) {
      return mcpToolError(body, "WORKSPACE_ROUTE_UNRESOLVED", "Remote workspace ownership could not be verified.");
    }
    // Exclude only this materialization, never a matching ID owned by another runtime.
    const reservedWorkspaceIds = new Set(
      [...primaryWorkspaceIds].filter((id) => id !== previous?.workspaceId),
    );
    for (const materialization of await this.listStoredMaterializations(principal.userId)) {
      if (materialization.id !== previous?.id) reservedWorkspaceIds.add(materialization.workspaceId);
    }
    for (const candidate of this.getCompanionRouteCandidates(principal.userId)) {
      for (const id of candidate.workspaceIds) reservedWorkspaceIds.add(id);
    }
    const workspaceId = selectAvailableRuntimeWorkspaceId(
      previous?.workspaceId ?? (targetName || access.repository.name),
      `${runtimeId}:${repositoryId}`,
      reservedWorkspaceIds,
      "remote",
    );

    const internalArguments = {
      repositoryId,
      name: access.repository.name,
      remoteUrls: [...remoteUrls],
      ...(targetName ? { targetName } : {}),
      workspaceId,
    };
    const prepareRequest = {
      jsonrpc: "2.0",
      id: `edge-remote-materialize-prepare-${crypto.randomUUID()}`,
      method: "tools/call",
      params: {
        name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
        arguments: { ...internalArguments, dryRun: true },
      },
    };

    const prepareResponse = await this.relayAuthenticatedRequestTo(
      request,
      JSON.stringify(prepareRequest),
      principal,
      connector,
      EDGE_PROTOCOL_VERSION,
    );
    const planned = await readInternalMaterializationResponse(prepareResponse);
    if (!planned ||
        planned.repositoryId !== repositoryId ||
        planned.workspaceId !== workspaceId) {
      return mcpToolError(
        body,
        "REPOSITORY_MATERIALIZATION_FAILED",
        "Remote repository materialization validation failed.",
      );
    }

    const previousForPlannedWorkspace = (await this.accountStore.listMaterializations(
      principal.userId,
      repositoryId,
    )).find((value) =>
      value.runtimeId === runtimeId &&
      value.workspaceId === planned.workspaceId
    ) ?? null;
    let cloudCommitted = false;
    try {
      await this.ctx.storage.transaction(async (transaction) => {
        const transactionalStore = new EdgeAccountStore(transaction);
        await transactionalStore.upsertRuntimeMaterialization(
          principal.userId,
          runtimeId,
          {
            ...(previous ? { id: previous.id } : {}),
            repositoryId,
            workspaceId: planned.workspaceId,
            path: planned.path,
            platform: "linux",
          },
        );
      });
      cloudCommitted = true;

      const materializeRequest = {
        jsonrpc: "2.0",
        id: `edge-remote-materialize-commit-${crypto.randomUUID()}`,
        method: "tools/call",
        params: {
          name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
          arguments: {
            ...internalArguments,
            workspaceId: planned.workspaceId,
            dryRun: false,
          },
        },
      };
      const materializeResponse = await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(materializeRequest),
        principal,
        connector,
        EDGE_PROTOCOL_VERSION,
      );
      const actual = await readInternalMaterializationResponse(materializeResponse);
      if (!actual ||
          actual.repositoryId !== planned.repositoryId ||
          actual.workspaceId !== planned.workspaceId ||
          companionPathKey(actual.path, "linux") !==
            companionPathKey(planned.path, "linux")) {
        throw new Error(
          "Remote repository materialization changed after validation.",
        );
      }

      this.primaryWorkspaceIds = null;
      const details = await this.repositoryControlPlane.readRepositoryDetails(
        principal.userId,
        repositoryId,
      );
      if (!details) {
        throw new Error("Materialized repository details became unavailable.");
      }
      const materialization = details.materializations.find((value) =>
        value.runtimeId === runtimeId &&
        value.workspaceId === planned.workspaceId
      );
      if (!materialization) {
        throw new Error("Remote materialized repository state is unavailable.");
      }
      return mcpToolSuccess(body, {
        repository: details,
        materialization,
      });
    } catch (error) {
      let rollbackFailure: string | null = null;
      if (cloudCommitted) {
        try {
          await this.ctx.storage.transaction(async (transaction) => {
            const transactionalStore = new EdgeAccountStore(transaction);
            const original = previous ?? previousForPlannedWorkspace;
            if (original) {
              await transactionalStore.upsertRuntimeMaterialization(
                principal.userId,
                runtimeId,
                {
                  id: original.id,
                  repositoryId: original.repositoryId,
                  workspaceId: original.workspaceId,
                  path: original.path,
                  platform: original.platform,
                },
              );
              return;
            }
            const current = (await transactionalStore.listMaterializations(
              principal.userId,
              repositoryId,
            )).find((value) =>
              value.runtimeId === runtimeId &&
              value.workspaceId === planned.workspaceId
            );
            if (current) {
              const removed = await transactionalStore.deleteMaterialization(
                principal.userId,
                repositoryId,
                current.id,
              );
              if (!removed) {
                throw new Error("Remote materialization rollback failed.");
              }
            }
          });
        } catch (rollbackError) {
          rollbackFailure = rollbackError instanceof Error
            ? rollbackError.message
            : "Remote materialization rollback failed.";
        }
      }

      const message = error instanceof Error
        ? error.message
        : "Remote repository materialization failed.";
      if (rollbackFailure) {
        return mcpToolError(
          body,
          "REPOSITORY_MATERIALIZATION_ROLLBACK_FAILED",
          `${message} Rollback failure: ${rollbackFailure}`,
        );
      }
      return mcpToolError(
        body,
        "REPOSITORY_MATERIALIZATION_FAILED",
        message,
      );
    }
  }

  private async relocateRepositoryOnCompanion(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal & { userId: string },
    invocation: { id: string | number | null; name: string; arguments: Record<string, unknown> },
  ): Promise<Response> {
    const args = invocation.arguments;
    const repositoryId = typeof args.repositoryId === "string" ? args.repositoryId : "";
    const materializationId = typeof args.materializationId === "string" ? args.materializationId : "";
    const expectedWorkspaceId = typeof args.expectedWorkspaceId === "string" ? args.expectedWorkspaceId : "";
    const expectedPath = typeof args.expectedPath === "string" ? args.expectedPath : "";
    const targetWorkspaceId = typeof args.targetWorkspaceId === "string" ? args.targetWorkspaceId : "";
    const targetDirectoryName = typeof args.targetDirectoryName === "string" ? args.targetDirectoryName : undefined;
    const mode = args.mode === undefined ? "validate" : args.mode;
    if (!/^repo_[0-9a-f-]{36}$/iu.test(repositoryId) ||
        !/^mat_[0-9a-f-]{36}$/iu.test(materializationId) ||
        !expectedWorkspaceId || !expectedPath ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(targetWorkspaceId) ||
        (targetDirectoryName !== undefined && (targetDirectoryName.length > 100 || !targetDirectoryName.trim())) ||
        (mode !== "validate" && mode !== "apply")) {
      return mcpToolError(body, "INVALID_ARGUMENT", "Relocation arguments are invalid.");
    }

    const access = await this.accountStore.getRepositoryForUser(principal.userId, repositoryId);
    if (!access || access.role === "viewer") {
      return mcpToolError(body, "REPOSITORY_NOT_FOUND", "Repository is not writable by this user.");
    }
    const currentMaterializations = await this.accountStore.listMaterializations(principal.userId, repositoryId);
    const existing = currentMaterializations.find((value) => value.id === materializationId);
    if (!existing?.deviceId) {
      return mcpToolError(body, "MATERIALIZATION_NOT_FOUND", "Selected materialization is not a companion-owned repository.");
    }
    if (currentMaterializations.filter((value) => value.deviceId === existing.deviceId).length !== 1) {
      return mcpToolError(body, "MATERIALIZATION_AMBIGUOUS", "Repository has multiple materializations on this device.");
    }
    if (existing.workspaceId !== expectedWorkspaceId ||
        companionPathKey(existing.path, existing.platform) !== companionPathKey(expectedPath, existing.platform)) {
      return mcpToolError(body, "EXECUTION_STATE_INVALID", "Materialization no longer matches the supplied workspace and path.");
    }
    const selected = this.getReadyCompanionsForUser(principal.userId, existing.deviceId)[0];
    if (!selected || !selected.attachment.workspaces?.some((value) => value.workspaceId === expectedWorkspaceId)) {
      return mcpToolError(body, "AGENT_UNAVAILABLE", "Selected materialization is not online on its registered device.");
    }

    const primaryWorkspaceIds = await this.ensurePrimaryWorkspaceIds(request, principal);
    if (primaryWorkspaceIds === null) {
      return mcpToolError(body, "WORKSPACE_ROUTE_UNRESOLVED", "Primary workspace IDs could not be verified.");
    }
    const reserved = new Set(primaryWorkspaceIds);
    for (const value of await this.listStoredMaterializations(principal.userId)) {
      if (value.id !== materializationId) reserved.add(value.workspaceId);
    }
    for (const device of this.getCompanionRouteCandidates(principal.userId)) {
      for (const id of device.workspaceIds) {
        if (device.deviceId !== existing.deviceId || id !== existing.workspaceId) reserved.add(id);
      }
    }
    if (targetWorkspaceId !== expectedWorkspaceId && reserved.has(targetWorkspaceId)) {
      return mcpToolError(body, "WORKSPACE_ID_COLLISION", "Target workspace ID is already allocated to another runtime.");
    }

    const internalArgs = {
      repositoryId, expectedWorkspaceId, expectedPath, targetWorkspaceId,
      ...(targetDirectoryName === undefined ? {} : { targetDirectoryName }),
    };
    const invokeLocal = async (input: Record<string, unknown>) => {
      const relay = {
        jsonrpc: "2.0",
        id: "edge-relocate-" + crypto.randomUUID(),
        method: "tools/call",
        params: {
          name: COMPANION_INTERNAL_RELOCATE_REPOSITORY_TOOL,
          arguments: input,
        },
      };
      return readInternalRelocationResponse(await this.relayAuthenticatedRequestTo(
        request, JSON.stringify(relay), principal, selected.webSocket, COMPANION_PROTOCOL_VERSION,
      ));
    };
    const planned = await invokeLocal({ ...internalArgs, dryRun: true });
    if (!planned || planned.repositoryId !== repositoryId ||
        planned.before.workspaceId !== expectedWorkspaceId ||
        companionPathKey(planned.before.path, existing.platform) !== companionPathKey(expectedPath, existing.platform) ||
        planned.after.workspaceId !== targetWorkspaceId) {
      return mcpToolError(body, "REPOSITORY_RELOCATION_FAILED", "Companion relocation validation failed.");
    }
    const result = { repositoryId, materializationId, before: planned.before, after: planned.after };
    if (mode === "validate") return mcpToolSuccess(body, { ...result, status: "validated" });

    try {
      await this.ctx.storage.transaction(async (transaction) => {
        const store = new EdgeAccountStore(transaction);
        const current = (await store.listMaterializations(principal.userId, repositoryId))
          .find((value) => value.id === materializationId);
        if (!current || current.deviceId !== existing.deviceId ||
            current.workspaceId !== expectedWorkspaceId ||
            companionPathKey(current.path, existing.platform) !== companionPathKey(expectedPath, existing.platform)) {
          throw new Error("Repository materialization changed during relocation.");
        }
        for (const { repository } of await store.listRepositories(principal.userId)) {
          for (const other of await store.listMaterializations(principal.userId, repository.id)) {
            if (other.id !== materializationId && other.workspaceId === targetWorkspaceId) {
              throw new Error("Target workspace ID was allocated during relocation.");
            }
          }
        }
        await store.upsertMaterialization(principal.userId, existing.deviceId!, {
          id: materializationId,
          repositoryId,
          workspaceId: planned.after.workspaceId,
          path: planned.after.path,
          platform: existing.platform,
        });
      });
    } catch (error) {
      return mcpToolError(body, "REPOSITORY_RELOCATION_FAILED",
        error instanceof Error ? error.message : "Cloud relocation validation failed.");
    }

    // Cloud identity is reserved before moving the local folder. Its ID is
    // reused on companion re-announcement.
    const applied = await invokeLocal({ ...internalArgs, dryRun: false }).catch(() => null);
    if (applied && applied.repositoryId === repositoryId &&
        applied.before.workspaceId === planned.before.workspaceId &&
        companionPathKey(applied.before.path, existing.platform) === companionPathKey(planned.before.path, existing.platform) &&
        applied.after.workspaceId === planned.after.workspaceId &&
        companionPathKey(applied.after.path, existing.platform) === companionPathKey(planned.after.path, existing.platform)) {
      return mcpToolSuccess(body, { ...result, status: "completed" });
    }

    // A closed socket is not evidence that the rename failed. Only restore
    // cloud metadata after proving the original local directory still exists.
    const originalStillPresent = await invokeLocal({ ...internalArgs, dryRun: true }).catch(() => null);
    if (originalStillPresent &&
        originalStillPresent.before.workspaceId === expectedWorkspaceId &&
        companionPathKey(originalStillPresent.before.path, existing.platform) === companionPathKey(expectedPath, existing.platform)) {
      try {
        await this.ctx.storage.transaction(async (transaction) => {
          const store = new EdgeAccountStore(transaction);
          const current = (await store.listMaterializations(principal.userId, repositoryId))
            .find((value) => value.id === materializationId);
          if (!current || current.deviceId !== existing.deviceId ||
              current.workspaceId !== planned.after.workspaceId ||
              companionPathKey(current.path, existing.platform) !== companionPathKey(planned.after.path, existing.platform)) {
            throw new Error("Cloud materialization changed; automatic restoration was stopped.");
          }
          await store.upsertMaterialization(principal.userId, existing.deviceId!, {
            id: materializationId,
            repositoryId,
            workspaceId: existing.workspaceId,
            path: existing.path,
            platform: existing.platform,
          });
        });
        return mcpToolError(body, "REPOSITORY_RELOCATION_FAILED", "Local rename failed; cloud identity restored.");
      } catch {
        // Concurrent change or storage failure: preserve state for inspection.
      }
    }
    return mcpToolError(body, "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
      "Relocation outcome cannot be confirmed. Inspect get_repository and the device directory before retrying.");
  }

  private async materializeRepositoryOnCompanion(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal & { userId: string },
    invocation: { id: string | number | null; name: string; arguments: Record<string, unknown> },
  ): Promise<Response> {
    const repositoryId = typeof invocation.arguments.repositoryId === "string"
      ? invocation.arguments.repositoryId
      : "";
    const targetName = typeof invocation.arguments.targetName === "string"
      ? invocation.arguments.targetName.trim()
      : undefined;
    const requestedDeviceId = typeof invocation.arguments.deviceId === "string"
      ? invocation.arguments.deviceId
      : undefined;
    if (!repositoryId) {
      return mcpToolError(body, "INVALID_ARGUMENT", "repositoryId is required.");
    }

    const access = await this.accountStore.getRepositoryForUser(
      principal.userId,
      repositoryId,
    );
    if (!access) {
      return mcpToolError(
        body,
        "REPOSITORY_NOT_FOUND",
        "Repository is not available to this user.",
      );
    }
    const remoteUrls = access.repository.remoteUrls ?? [];
    if (remoteUrls.length === 0) {
      return mcpToolError(
        body,
        "REPOSITORY_REMOTE_REQUIRED",
        "Repository has no remote source that can be materialized on another device.",
      );
    }

    const selection = selectCompanionDevice(
      this.getCompanionRouteCandidates(principal.userId),
      requestedDeviceId,
    );
    if (selection.kind === "none") {
      return mcpToolError(
        body,
        "AGENT_UNAVAILABLE",
        "No authorized MCP V3 local runtime is online for repository materialization.",
      );
    }
    if (selection.kind === "ambiguous") {
      return mcpToolError(
        body,
        "DEVICE_SELECTION_REQUIRED",
        "More than one MCP V3 device is online; choose a deviceId.",
      );
    }

    const selected = selection.candidate.target;
    const deviceId = selection.candidate.deviceId;
    const existingForDevice = (await this.accountStore.listMaterializations(
      principal.userId,
      repositoryId,
    )).filter((value) => value.deviceId === deviceId);
    if (existingForDevice.length > 1) {
      return mcpToolError(
        body,
        "MATERIALIZATION_AMBIGUOUS",
        "Repository has more than one materialization on the selected device.",
      );
    }
    const previous = existingForDevice[0] ?? null;

    const internalArguments = {
      repositoryId,
      name: access.repository.name,
      remoteUrls: [...remoteUrls],
      ...(targetName ? { targetName } : {}),
      ...(previous ? { workspaceId: previous.workspaceId } : {}),
    };
    const prepareRequest = {
      jsonrpc: "2.0",
      id: `edge-materialize-prepare-${crypto.randomUUID()}`,
      method: "tools/call",
      params: {
        name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
        arguments: { ...internalArguments, dryRun: true },
      },
    };

    const prepareResponse = await this.relayAuthenticatedRequestTo(
      request,
      JSON.stringify(prepareRequest),
      principal,
      selected.webSocket,
      COMPANION_PROTOCOL_VERSION,
    );
    let planned = await readInternalMaterializationResponse(prepareResponse);
    if (!planned || planned.repositoryId !== repositoryId) {
      return mcpToolError(
        body,
        "REPOSITORY_MATERIALIZATION_FAILED",
        "Local repository materialization validation failed.",
      );
    }

    const primaryWorkspaceIds = await this.ensurePrimaryWorkspaceIds(request, principal);
    if (primaryWorkspaceIds === null) {
      return mcpToolError(body, "WORKSPACE_ROUTE_UNRESOLVED", "Local workspace ownership could not be verified.");
    }
    const reservedWorkspaceIds = new Set(primaryWorkspaceIds);
    for (const materialization of await this.listStoredMaterializations(principal.userId)) {
      if (materialization.id !== previous?.id) reservedWorkspaceIds.add(materialization.workspaceId);
    }
    for (const candidate of this.getCompanionRouteCandidates(principal.userId)) {
      if (candidate.deviceId !== deviceId) {
        for (const id of candidate.workspaceIds) reservedWorkspaceIds.add(id);
      }
    }
    if (reservedWorkspaceIds.has(planned.workspaceId)) {
      const uniqueId = selectAvailableCompanionWorkspaceId(
        planned.workspaceId, `${deviceId}:${repositoryId}`, reservedWorkspaceIds,
      );
      const correctedRequest = {
        ...prepareRequest,
        id: `edge-materialize-unique-prepare-${crypto.randomUUID()}`,
        params: {
          ...prepareRequest.params,
          arguments: { ...internalArguments, workspaceId: uniqueId, dryRun: true },
        },
      };
      const correctedResponse = await this.relayAuthenticatedRequestTo(
        request, JSON.stringify(correctedRequest), principal,
        selected.webSocket, COMPANION_PROTOCOL_VERSION,
      );
      const corrected = await readInternalMaterializationResponse(correctedResponse);
      if (!corrected || corrected.repositoryId !== repositoryId ||
          corrected.workspaceId !== uniqueId ||
          companionPathKey(corrected.path, selected.attachment.platform) !==
            companionPathKey(planned.path, selected.attachment.platform)) {
        return mcpToolError(body, "REPOSITORY_MATERIALIZATION_FAILED", "Local workspace id reallocation failed validation.");
      }
      planned = corrected;
    }

    const previousForPlannedWorkspace = (await this.accountStore.listMaterializations(
      principal.userId,
      repositoryId,
    )).find((value) =>
      value.deviceId === deviceId &&
      value.workspaceId === planned.workspaceId
    ) ?? null;
    let cloudCommitted = false;
    try {
      await this.ctx.storage.transaction(async (transaction) => {
        const transactionalStore = new EdgeAccountStore(transaction);
        await transactionalStore.upsertMaterialization(
          principal.userId,
          deviceId,
          {
            ...(previous ? { id: previous.id } : {}),
            repositoryId,
            workspaceId: planned.workspaceId,
            path: planned.path,
            platform: selected.attachment.platform ?? "unknown",
          },
        );
      });
      cloudCommitted = true;

      const materializeRequest = {
        jsonrpc: "2.0",
        id: `edge-materialize-commit-${crypto.randomUUID()}`,
        method: "tools/call",
        params: {
          name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
          arguments: {
            ...internalArguments,
            workspaceId: planned.workspaceId,
            dryRun: false,
          },
        },
      };
      const materializeResponse = await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(materializeRequest),
        principal,
        selected.webSocket,
        COMPANION_PROTOCOL_VERSION,
      );
      const actual = await readInternalMaterializationResponse(
        materializeResponse,
      );
      if (!actual ||
          actual.repositoryId !== planned.repositoryId ||
          actual.workspaceId !== planned.workspaceId ||
          companionPathKey(actual.path, selected.attachment.platform) !==
            companionPathKey(planned.path, selected.attachment.platform)) {
        throw new Error(
          "Local repository materialization changed after validation.",
        );
      }

      const details = await this.repositoryControlPlane.readRepositoryDetails(
        principal.userId,
        repositoryId,
      );
      if (!details) {
        throw new Error("Materialized repository details became unavailable.");
      }
      const materialization = details.materializations.find((value) =>
        value.deviceId === deviceId &&
        value.workspaceId === planned.workspaceId
      );
      if (!materialization) {
        throw new Error("Materialized repository state is unavailable.");
      }
      return mcpToolSuccess(body, {
        repository: details,
        materialization,
      });
    } catch (error) {
      let rollbackFailure: string | null = null;
      if (cloudCommitted) {
        try {
          await this.ctx.storage.transaction(async (transaction) => {
            const transactionalStore = new EdgeAccountStore(transaction);
            const original = previous ?? previousForPlannedWorkspace;
            if (original) {
              await transactionalStore.upsertMaterialization(
                principal.userId,
                deviceId,
                {
                  id: original.id,
                  repositoryId: original.repositoryId,
                  workspaceId: original.workspaceId,
                  path: original.path,
                  platform: original.platform,
                },
              );
              return;
            }
            const current = (await transactionalStore.listMaterializations(
              principal.userId,
              repositoryId,
            )).find((value) =>
              value.deviceId === deviceId &&
              value.workspaceId === planned.workspaceId
            );
            if (current) {
              const removed = await transactionalStore.deleteMaterialization(
                principal.userId,
                repositoryId,
                current.id,
              );
              if (!removed) {
                throw new Error("Cloud materialization rollback failed.");
              }
            }
          });
        } catch (rollbackError) {
          rollbackFailure = rollbackError instanceof Error
            ? rollbackError.message
            : "Cloud materialization rollback failed.";
        }
      }

      const message = error instanceof Error
        ? error.message
        : "Repository materialization failed.";
      if (rollbackFailure) {
        return mcpToolError(
          body,
          "REPOSITORY_MATERIALIZATION_ROLLBACK_FAILED",
          `${message} Rollback failure: ${rollbackFailure}`,
        );
      }
      return mcpToolError(
        body,
        "REPOSITORY_MATERIALIZATION_FAILED",
        message,
      );
    }
  }

  private async relayAggregatedWorkspaceList(
    request: Request,
    body: unknown,
    principal: AuthenticatedEdgePrincipal,
    unavailableResponse?: () => Response,
  ): Promise<Response> {
    if (this.contractReadbackRequired) return new Response(null, { status: 503 });
    const catalog = this.activeMcpCatalog;
    const primaryConnector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    let primaryWorkspaces: WorkspaceListEntry[] = [];
    if (primaryConnector) {
      const primaryResponse = await this.relayAuthenticatedRequestTo(
        request,
        JSON.stringify(body),
        principal,
        primaryConnector,
        EDGE_PROTOCOL_VERSION,
        unavailableResponse,
      );
      const parsed = await readWorkspaceListResponse(primaryResponse.clone());
      if (catalog !== this.activeMcpCatalog || this.contractReadbackRequired ||
          this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== primaryConnector) {
        return new Response(null, { status: 503 });
      }
      if (parsed === null) return primaryResponse;
      primaryWorkspaces = parsed;
    }

    const merged = new Map<string, WorkspaceListEntry>();
    for (const workspace of primaryWorkspaces) merged.set(workspace.id, workspace);
    this.primaryWorkspaceIds = new Set(primaryWorkspaces.map((workspace) => workspace.id));

    for (const { attachment } of this.getReadyCompanionsForUser(principal.userId!)) {
      for (const workspace of attachment.workspaces ?? []) {
        if (merged.has(workspace.workspaceId)) {
          return mcpToolError(body, "WORKSPACE_ID_COLLISION", `workspaceId '${workspace.workspaceId}' is announced by more than one runtime.`);
        }
        merged.set(workspace.workspaceId, {
          id: workspace.workspaceId,
          name: workspace.name,
          workspaceKind: workspace.workspaceKind,
          enabled: true,
          permissionProfile: workspace.permissionProfile,
          confirmationMode: workspace.confirmationMode,
          writesEnabled: workspace.writesEnabled,
          shellsEnabled: workspace.shellsEnabled,
          allowedShells: [...workspace.allowedShells],
        });
      }
    }

    return mcpToolSuccess(body, {
      workspaces: [...merged.values()].sort((left, right) => left.id.localeCompare(right.id)),
    });
  }

  private async listStoredMaterializations(userId: string): Promise<StoredMaterialization[]> {
    const materializations: StoredMaterialization[] = [];
    for (const { repository } of await this.accountStore.listRepositories(userId)) {
      materializations.push(...await this.accountStore.listMaterializations(userId, repository.id));
    }
    return materializations;
  }

  private async getOrCreatePrimaryRuntimeId(): Promise<string> {
    const existing = await this.ctx.storage.get<string>(PRIMARY_RUNTIME_ID_STORAGE_KEY);
    if (existing && /^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(existing)) {
      return existing;
    }
    const runtimeId = `rt_${crypto.randomUUID()}`;
    await this.ctx.storage.put(PRIMARY_RUNTIME_ID_STORAGE_KEY, runtimeId);
    return runtimeId;
  }

  private async getCurrentPrimaryBrowserAffinity(): Promise<BrowserRuntimeAffinity | null> {
    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) return null;
    const browserEpoch = this.readConnectorAttachment(connector)?.runtime?.browserEpoch;
    if (!browserEpoch) return null;
    return {
      version: 3,
      runtimeId: await this.getOrCreatePrimaryRuntimeId(),
      browserEpoch,
    };
  }

  private async ensurePrimaryWorkspaceIds(
    request: Request,
    principal: AuthenticatedEdgePrincipal,
  ): Promise<Set<string> | null> {
    if (this.contractReadbackRequired) return null;
    if (this.primaryWorkspaceIds) return this.primaryWorkspaceIds;
    const catalog = this.activeMcpCatalog;
    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) {
      this.primaryWorkspaceIds = new Set<string>();
      return this.primaryWorkspaceIds;
    }
    const probe = {
      jsonrpc: "2.0",
      id: `edge-workspace-probe-${crypto.randomUUID()}`,
      method: "tools/call",
      params: { name: "list_workspaces", arguments: {} },
    };
    const response = await this.relayAuthenticatedRequestTo(
      request,
      JSON.stringify(probe),
      principal,
      connector,
      EDGE_PROTOCOL_VERSION,
    );
    const workspaces = await readWorkspaceListResponse(response);
    if (workspaces === null || this.contractReadbackRequired || catalog !== this.activeMcpCatalog ||
        this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== connector) return null;
    this.primaryWorkspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    return this.primaryWorkspaceIds;
  }

  private async waitForExecutionReconnect(): Promise<boolean> {
    if (this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== null) return true;

    const telemetry = await this.connectorTelemetry.read();
    if (
      telemetry.reconnectGraceStartedAt === undefined ||
      telemetry.reconnectGraceGeneration === undefined ||
      telemetry.reconnectGraceGeneration !== telemetry.connectionGeneration
    ) {
      return false;
    }

    const disconnectedAt = Date.parse(telemetry.reconnectGraceStartedAt);
    if (!Number.isFinite(disconnectedAt)) return false;
    const deadline = disconnectedAt + EDGE_CONNECTOR_RECONNECT_GRACE_MS;

    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      await delay(Math.max(1, Math.min(EDGE_CONNECTOR_RECONNECT_POLL_MS, remainingMs)));
      if (this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== null) return true;
    }
    return false;
  }

  private async handleCompanionUpgrade(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "websocket_required" }, 426);
    }

    let runtime: EdgeControlPlaneRuntime;
    try {
      runtime = this.getControlRuntime();
    } catch (error) {
      if (error instanceof EdgeControlPlaneConfigurationError) {
        return jsonResponse({ error: "edge_control_plane_not_configured" }, 503);
      }
      throw error;
    }

    let principal: AuthenticatedEdgePrincipal;
    try {
      principal = await runtime.authenticator.authenticate(request);
    } catch (error) {
      if (error instanceof EdgeAuthenticationError) return error.toResponse();
      throw error;
    }
    if (!principal.userId) {
      return jsonResponse({ error: "individual_identity_required" }, 403);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({
      role: "companion",
      ready: false,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      userId: principal.userId,
    } satisfies CompanionAttachment);
    this.ctx.acceptWebSocket(server, ["companion"]);
    server.send(JSON.stringify({ type: "companion-hello", protocolVersion: COMPANION_PROTOCOL_VERSION }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleCompanionMessage(
    webSocket: WebSocket,
    message: string,
    attachment: CompanionAttachment,
  ): Promise<void> {
    const parsed = parseCompanionToEdgeMessage(message);
    if (!parsed) {
      webSocket.close(1008, "Invalid companion message");
      return;
    }

    if (parsed.type === "companion-audit-batch") {
      // The account is taken solely from the verified companion session;
      // no device-provided user scope is ever trusted.
      if (!attachment.ready || !attachment.deviceId) {
        webSocket.close(1008, "Audit message before device registration");
        return;
      }
      if (!(await this.accountStore.getActiveDeviceForUser(attachment.userId, attachment.deviceId))) {
        webSocket.close(1008, "Device no longer authorized");
        return;
      }
      try {
        await new CloudAuditStore(this.ctx.storage).append(
          attachment.userId, attachment.deviceId, parsed,
        );
        webSocket.send(JSON.stringify({
          type: "companion-audit-ack",
          protocolVersion: COMPANION_PROTOCOL_VERSION,
          batchId: parsed.batchId,
        }));
      } catch {
        // No ACK: the companion retries in memory. Audit storage failure
        // cannot terminate device presence or independent tool execution.
      }
      return;
    }
    if (parsed.type === "companion-heartbeat") {
      if (!attachment.ready || !attachment.deviceId) {
        webSocket.close(1008, "Companion heartbeat before registration");
        return;
      }
      webSocket.send(JSON.stringify({
        type: "companion-heartbeat-ack",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        heartbeatId: parsed.heartbeatId,
      }));
      return;
    }

    if (parsed.type === "companion-update-status") {
      if (!attachment.ready || !attachment.deviceId) return;
      this.relayCompanionUpdateStatus(parsed.status);
      return;
    }

    if (parsed.type === "companion-wake-event") {
      if (!attachment.ready || !attachment.deviceId) return;
      if (!(await this.accountStore.getActiveDeviceForUser(attachment.userId, attachment.deviceId))) {
        webSocket.close(1008, "Device no longer authorized");
        return;
      }
      await this.acceptWakeEvent(webSocket, parsed.event, parsed.deliveryId, COMPANION_PROTOCOL_VERSION, attachment.userId);
      return;
    }
    if (parsed.type === "companion-progress") {
      if (!attachment.ready || !attachment.deviceId) return;
      await this.progressPlans.applyUpdate(parsed.update, attachment.userId).catch(() => false);
      return;
    }

    if (parsed.type === "companion-user-messages") {
      if (!attachment.ready || !attachment.deviceId) return;
      webSocket.serializeAttachment({
        ...attachment,
        pendingUserMessages: parsed.pending,
      } satisfies CompanionAttachment);
      return;
    }

    if (parsed.type === "companion-ready") {
      let device;
      try {
        device = await this.accountStore.registerDevice(attachment.userId, {
          ...(parsed.registration.deviceId === undefined ? {} : { deviceId: parsed.registration.deviceId }),
          displayName: parsed.registration.displayName,
          platform: parsed.registration.platform,
        });
        const workspaceIds = new Set(parsed.workspaces.map((workspace) => workspace.workspaceId));
        for (const materialization of parsed.materializations) {
          // Repository bindings are optional device resources, not prerequisites
          // for the authenticated computer, browser or unrelated workspaces.
          if (!workspaceIds.has(materialization.workspaceId) ||
              !(await this.accountStore.getRepositoryForUser(attachment.userId, materialization.repositoryId))) {
            continue;
          }
          try {
            const binding = {
              repositoryId: materialization.repositoryId,
              workspaceId: materialization.workspaceId,
              path: materialization.path,
              platform: parsed.registration.platform,
            };
            if (attachment.ready && attachment.deviceId === device.id) {
              await this.accountStore.reannounceMaterialization(attachment.userId, device.id, binding);
            } else {
              await this.accountStore.upsertMaterialization(attachment.userId, device.id, binding);
            }
          } catch (error) {
            // A full repository quota affects this binding, not device presence.
            // Unexpected storage or identity errors must still fail closed.
            if (error instanceof Error && error.message === "Materialization limit reached.") continue;
            throw error;
          }
        }
      } catch {
        webSocket.close(1008, "Companion registration rejected");
        return;
      }

      for (const candidate of this.ctx.getWebSockets("companion")) {
        if (candidate === webSocket) continue;
        const current = this.readCompanionAttachment(candidate);
        if (current?.deviceId === device.id && candidate.readyState === WebSocket.OPEN) {
          candidate.serializeAttachment(retireReplacedCompanion(current));
          try { candidate.close(4000, "device reconnected"); } catch { /* already closing */ }
        }
      }

      const currentAttachment = this.readCompanionAttachment(webSocket);
      webSocket.serializeAttachment({
        role: "companion",
        ready: true,
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        receiptConnectionId: currentAttachment?.deviceId === device.id ? currentAttachment.receiptConnectionId ?? crypto.randomUUID() : crypto.randomUUID(),
        userId: attachment.userId,
        deviceId: device.id,
        displayName: device.displayName,
        platform: device.platform,
        capabilities: [...parsed.registration.capabilities],
        workspaces: parsed.workspaces.map((workspace) => ({ ...workspace, allowedShells: [...workspace.allowedShells] })),
      } satisfies CompanionAttachment);
      webSocket.send(JSON.stringify({
        type: "companion-registered",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        deviceId: device.id,
        features: ["userMessagesV1", PROGRESS_FEATURE, COMPANION_UPDATE_FEATURE, COMPANION_AUDIT_FEATURE, PERSISTENT_PROGRESS_FEATURE, WAKE_ACK_FEATURE],
      }));
      return;
    }

    const pending = this.pending.get(parsed.requestId);
    if (pending && pending.connector !== webSocket) return;
    if ((!pending || pending.receiptDispatch) && attachment.ready && attachment.receiptConnectionId &&
        utf8ByteLength(parsed.body) <= MAX_EDGE_RESPONSE_BODY_BYTES) {
      // A late response may arrive after cancellation or DO reconstruction.
      // Only the persisted Edge-generated socket nonce + typed RPC ID can drain it.
      this.ctx.waitUntil(this.accountStore.reconcileReceiptDispatchReply(parsed.requestId,attachment.receiptConnectionId,parsed.status,parsed.body)
        .then(() => undefined, () => undefined));
    }
    if (!pending) return;
    pending.observeResponseBytes?.(utf8ByteLength(parsed.body));
    this.pending.delete(parsed.requestId);
    clearTimeout(pending.timeout);
    pending.releaseAbort();
    if (utf8ByteLength(parsed.body) > MAX_EDGE_RESPONSE_BODY_BYTES) {
      pending.resolve(jsonResponse({ error: "companion_response_too_large" }, 502));
      return;
    }
    const headers = collectAllowedResponseHeaders(parsed.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
    headers.set("cache-control", "no-store");
    pending.resolve(new Response(
      parsed.status === 204 || parsed.status === 205 || parsed.status === 304
        ? null
        : parsed.body,
      { status: parsed.status, headers },
    ));
  }

  private readCompanionAttachment(webSocket: WebSocket): CompanionAttachment | null {
    const attachment = webSocket.deserializeAttachment();
    if (typeof attachment !== "object" || attachment === null ||
        !("role" in attachment) || attachment.role !== "companion" ||
        !("ready" in attachment) || typeof attachment.ready !== "boolean" ||
        !("protocolVersion" in attachment) || attachment.protocolVersion !== COMPANION_PROTOCOL_VERSION ||
        !("userId" in attachment) || typeof attachment.userId !== "string") return null;
    if ("receiptConnectionId" in attachment && attachment.receiptConnectionId !== undefined &&
        (typeof attachment.receiptConnectionId !== "string" || !RECEIPT_CONNECTION_ID.test(attachment.receiptConnectionId))) return null;
    if ("deviceId" in attachment && attachment.deviceId !== undefined && typeof attachment.deviceId !== "string") return null;
    if ("displayName" in attachment && attachment.displayName !== undefined && typeof attachment.displayName !== "string") return null;
    if ("platform" in attachment && attachment.platform !== undefined &&
        attachment.platform !== "windows" && attachment.platform !== "linux" && attachment.platform !== "macos" && attachment.platform !== "unknown") return null;
    if ("capabilities" in attachment && attachment.capabilities !== undefined &&
        (!Array.isArray(attachment.capabilities) || !attachment.capabilities.every((entry: unknown) => typeof entry === "string"))) return null;
    if ("workspaces" in attachment && attachment.workspaces !== undefined && !Array.isArray(attachment.workspaces)) return null;
    if ("pendingUserMessages" in attachment && attachment.pendingUserMessages !== undefined &&
        (typeof attachment.pendingUserMessages !== "number" || !Number.isInteger(attachment.pendingUserMessages))) return null;
    return attachment as CompanionAttachment;
  }

  private async handleConnectorUpgrade(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "websocket_required" }, 426);
    }
    const protocolVersion = resolveConnectorProtocol(new URL(request.url));
    if (protocolVersion === null) {
      return jsonResponse({ error: "connector_protocol_not_allowed" }, 409);
    }
    const transport = this.#ownerTransport;
    if (transport && !await transport.admits(request, this.edgeEnv.MCP_CONNECTOR_TOKEN, this.edgeEnv.MCP_PUBLIC_BASE_URL)) {
      return new Response(null, { status: 401 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    server.serializeAttachment({
      role: "connector",
      ready: false,
      protocolVersion,
      disconnectRecorded: false,
    } satisfies ConnectorAttachment);
    this.ctx.acceptWebSocket(server, ["connector"]);
    const offer = transport?.offer(server, () => {
      if (!this.hasPersistedContractRolloutState || !this.activeMcpCatalog || this.contractRolloutState.candidateContractRevision ||
          this.ctx.getWebSockets("connector").length !== 1 ||
          this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION) !== server) return;
      const a = this.readConnectorAttachment(server);
      if (!a?.runtime || a.disconnectRecorded !== false || !a.receiptConnectionId ||
          a.connectionGeneration !== a.runtime.connectionGeneration) return;
      return { receipt: a.receiptConnectionId, runtime: a.runtime };
    });
    server.send(JSON.stringify({ type: "edge-hello", protocolVersion,
      features: [WAKE_EVENTS_FEATURE, PROGRESS_FEATURE, UPDATE_WAKE_FEATURE, COMPANION_UPDATE_FEATURE, WAKE_ACK_FEATURE],
      ...offer }));

    return new Response(null, { status: 101, webSocket: client });
  }

  private async relayAuthenticatedRequest(
    request: Request,
    body: string,
    principal: AuthenticatedEdgePrincipal,
    unavailableResponse?: () => Response,
  ): Promise<Response> {
    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) return unavailableResponse?.() ?? jsonResponse({ error: "connector_unavailable" }, 503);
    return this.relayAuthenticatedRequestTo(
      request,
      body,
      principal,
      connector,
      EDGE_PROTOCOL_VERSION,
      unavailableResponse,
    );
  }

  private async relayAuthenticatedRequestTo(
    request: Request,
    body: string,
    principal: AuthenticatedEdgePrincipal,
    connector: WebSocket,
    protocolVersion: typeof EDGE_PROTOCOL_VERSION | typeof COMPANION_PROTOCOL_VERSION,
    unavailableResponse?: () => Response,
    timeoutMs = EDGE_RELAY_TIMEOUT_MS,
    nativeBrowserProvider?: NativeProviderRelayMetadata,
  ): Promise<Response> {
    const url = new URL(request.url);
    const path = `${url.pathname}${url.search}`;
    if (nativeBrowserProvider && (request.method !== "POST" || path !== "/mcp" ||
        !this.#browserOnlyLane?.isNativeBrowserProviderSocket(connector) || request.signal.aborted)) {
      return unavailableResponse?.() ?? jsonResponse({ error: "browser_provider_unavailable" }, 503);
    }
    if (!isAllowedEdgeRequest(request.method, path)) {
      return jsonResponse({ error: "edge_route_not_allowed" }, 404);
    }
    if (utf8ByteLength(body) > MAX_EDGE_REQUEST_BODY_BYTES) {
      return jsonResponse({ error: "request_too_large" }, 413);
    }

    const requestId = crypto.randomUUID();
    let receiptBinding: ReceiptDispatchBinding | undefined;
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(body); } catch { /* Other protocol requests are unchanged. */ }
    const invocation = readMcpToolInvocation(parsedBody);
    if (nativeBrowserProvider && (invocation?.id === null || invocation?.id === undefined))
      return unavailableResponse?.() ?? jsonResponse({ error: "browser_provider_unavailable" }, 503);
    const writerBatch = Array.isArray(parsedBody) && parsedBody.some(entry => {
      const call = readMcpToolInvocation(entry);
      return call && isReceiptWriterTool(call.name, call.arguments);
    });
    const writerCall = invocation && isReceiptWriterTool(invocation.name, invocation.arguments);
    let tracking: "untracked" | "tracked" | "blocked" = "untracked";
    if (writerBatch || writerCall) {
      try { tracking = await this.accountStore.receiptAdmissionTrackingMode(principal.userId); }
      catch { tracking = "blocked"; }
      if (tracking === "blocked") return invocation
        ? mcpToolError(parsedBody, "SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt writer admission is unavailable.")
        : jsonResponse({ error: "receipt_writer_admission_unavailable" }, 503);
    }
    if (tracking === "tracked" && writerBatch) return jsonResponse({ error: "receipt_writer_batch_not_supported" }, 400);
    if (tracking === "tracked" && invocation && writerCall) {
      if (invocation.id === null) return mcpToolError(parsedBody, "INVALID_ARGUMENT", "Receipt writer calls require a correlated request ID.");
      try {
        const companion = this.readCompanionAttachment(connector);
        const attachment = companion ?? this.readConnectorAttachment(connector);
        if (!attachment?.ready) return mcpToolError(parsedBody,"SOURCE_CONTROL_RECONCILIATION_REQUIRED","Receipt writer socket is not ready.");
        // Existing hibernating sockets may predate the ticket format. Assign
        // a nonce once on the Edge; it never comes from a remote message.
        const connectionId = attachment.receiptConnectionId ?? crypto.randomUUID();
        if (!attachment.receiptConnectionId) connector.serializeAttachment({...attachment,receiptConnectionId:connectionId});
        const binding={connectionId,rpcIdSha:await receiptDispatchRpcDigest(invocation.id)};
        const host = companion?.deviceId ?? (companion ? undefined : await this.ctx.storage.get<string>(PRIMARY_RUNTIME_ID_STORAGE_KEY));
        const workspace = typeof invocation.arguments.workspaceId === "string" ? invocation.arguments.workspaceId : undefined;
        if (!await this.accountStore.beginReceiptDispatch(requestId, binding, principal.userId, host, workspace)) {
          return mcpToolError(parsedBody, "SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt writer admission is held or cannot be verified.");
        }
        receiptBinding = binding;
      } catch {
        return mcpToolError(parsedBody, "SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt writer admission is unavailable.");
      }
      const current=this.readCompanionAttachment(connector) ?? this.readConnectorAttachment(connector);
      if (request.signal.aborted || !current?.ready || current.receiptConnectionId!==receiptBinding!.connectionId) {
        // No send was attempted, including if registration changed while the
        // ticket was being persisted. A send exception is NOT this case.
        await this.accountStore.finishUnsentReceiptDispatch(requestId,receiptBinding!).catch(() => false);
        return request.signal.aborted ? new Response(null, { status:499 }) :
          mcpToolError(parsedBody,"SOURCE_CONTROL_RECONCILIATION_REQUIRED","Receipt writer socket changed before dispatch.");
      }
    }
    const rootId = latencyId(request.headers.get(BROWSER_LATENCY_ID_HEADER)) ?? requestId;
    const envelope: EdgeHttpRequestMessage | CompanionHttpRequestMessage = {
      type: "http-request",
      protocolVersion,
      requestId,
      method: request.method as EdgeHttpRequestMessage["method"],
      path,
      headers: { ...collectAllowedRequestHeaders(request.headers),
        ...(nativeBrowserProvider ? { "mcp-session-id": nativeBrowserProvider.internalSessionId } : {}),
        [BROWSER_LATENCY_ID_HEADER]: rootId },
      body,
      principal,
    };
    const nativeWire = nativeBrowserProvider ? encodeNativeBrowserRelayEnvelope(envelope) : undefined;
    if (nativeWire === null) {
      return mcpToolError(parsedBody, "INVALID_ARGUMENT", "The cloud browser request exceeds the current transport message size.");
    }
    const measured = this.recordLatency({ requestId: rootId, relayRequestId: requestId }, browserLatencyOperation(body));
    const dispatchedAt = performance.now();
    const routingMs = this.requestEntries.has(request) ? Math.max(0, dispatchedAt - this.requestEntries.get(request)!) : undefined;

    let responseBytes: number | undefined;
    return new Promise<Response>((settle) => {
      const resolve = (response: Response) => {
        measured.finish(response.status === 499 ? "cancelled" : response.status === 504 ? "timeout" : response.ok ? "success" : "error",
          { responseBytes, routingMs, relayMs: Math.max(0, performance.now() - dispatchedAt), requestBytes: utf8ByteLength(body), responseStatus: response.status });
        settle(response);
      };
      const finishWithCancellation = (
        reason: EdgeHttpCancelMessage["reason"],
        response: Response,
      ) => {
        const pending = this.pending.get(requestId);
        if (!pending || pending.connector !== connector) return;
        this.pending.delete(requestId);
        clearTimeout(pending.timeout);
        pending.releaseAbort();
        this.sendCancellation(connector, requestId, reason, protocolVersion);
        resolve(response);
      };

      const timeout = setTimeout(() => {
        finishWithCancellation("timeout", jsonResponse({ error: protocolVersion === COMPANION_PROTOCOL_VERSION ? "companion_timeout" : "connector_timeout" }, 504));
      }, timeoutMs);
      const onAbort = () => finishWithCancellation("client_disconnected", new Response(null, { status: 499 }));
      request.signal.addEventListener("abort", onAbort, { once: true });
      const releaseAbort = () => request.signal.removeEventListener("abort", onAbort);

      this.pending.set(requestId, {
        resolve,
        timeout,
        releaseAbort,
        observeResponseBytes: bytes => { responseBytes = bytes; },
        ...(receiptBinding === undefined ? {} : { receiptDispatch: true as const }),
        ...(nativeBrowserProvider && invocation?.id != null ? { nativeBrowserRpcId: invocation.id } : {}),
        ...(nativeBrowserProvider?.memberCapture ? { nativeMemberCapture: nativeBrowserProvider.memberCapture } : {}),
        connector,
        ...(unavailableResponse === undefined ? {} : { unavailableResponse }),
      });

      if (protocolVersion === EDGE_PROTOCOL_VERSION && !nativeBrowserProvider) {
        this.updateConnectorTelemetry({ type: "request", at: new Date().toISOString(), requestId });
      }
      try {
        if (nativeBrowserProvider && (request.signal.aborted ||
            !this.#browserOnlyLane?.isNativeBrowserProviderSocket(connector))) throw new Error("Native browser closed");
        connector.send(nativeWire ?? JSON.stringify(envelope));
      } catch {
        clearTimeout(timeout);
        releaseAbort();
        this.pending.delete(requestId);
        resolve(unavailableResponse?.() ?? jsonResponse({ error: protocolVersion === COMPANION_PROTOCOL_VERSION ? "companion_send_failed" : "connector_send_failed" }, 503));
      }
    });
  }

  private sendCancellation(
    connector: WebSocket,
    requestId: string,
    reason: EdgeHttpCancelMessage["reason"],
    protocolVersion: 1 | 3,
  ): void {
    if (connector.readyState !== WebSocket.OPEN) return;
    const cancellation = {
      type: "http-cancel",
      protocolVersion,
      requestId,
      reason,
    };
    try {
      connector.send(JSON.stringify(cancellation));
    } catch {
      // The relay is already completing fail-closed; a cancellation send failure is non-fatal here.
    }
  }

  private selectReadyConnector(
    protocolVersion?: number,
    requireCompatible = false,
    closingCandidate?: { webSocket: WebSocket; attachment: ConnectorAttachment },
    requiredContractRevision?: string,
  ): WebSocket | null {
    if (requireCompatible && this.contractReadbackRequired) return null;
    let selected: WebSocket | null = null;
    let selectedAttachment: ConnectorAttachment | null = null;

    for (const webSocket of this.ctx.getWebSockets("connector")) {
      const isClosingCandidate = webSocket === closingCandidate?.webSocket;
      const attachment = isClosingCandidate
        ? closingCandidate.attachment
        : this.readConnectorAttachment(webSocket);
      if (attachment?.ready !== true ||
          (protocolVersion !== undefined && attachment.protocolVersion !== protocolVersion) ||
          (requireCompatible && attachment.contractCompatible !== true) ||
          (requiredContractRevision !== undefined &&
            attachment.runtime?.catalogContractRevision !== requiredContractRevision) ||
          (!isClosingCandidate && webSocket.readyState !== WebSocket.OPEN)) {
        continue;
      }

      if (selected === null || selectedAttachment === null ||
          isPreferredConnectorAttachment(attachment, selectedAttachment)) {
        selected = webSocket;
        selectedAttachment = attachment;
      }
    }
    return selected;
  }

  private getReadyConnector(protocolVersion?: number): WebSocket | null {
    return this.selectReadyConnector(protocolVersion);
  }

  private getPreferredReadyConnector(): WebSocket | null {
    return this.getReadyConnector(EDGE_PROTOCOL_VERSION);
  }

  private getExecutionReadyConnector(protocolVersion?: number): WebSocket | null {
    return this.selectReadyConnector(
      protocolVersion,
      true,
      undefined,
      this.contractRolloutState.activeContractRevision,
    );
  }

  private getReadyConnectorForContractRevision(revision: string): WebSocket | null {
    return this.selectReadyConnector(EDGE_PROTOCOL_VERSION, false, undefined, revision);
  }

  private getPreferredExecutionReadyConnector(
    closingCandidate?: { webSocket: WebSocket; attachment: ConnectorAttachment },
  ): WebSocket | null {
    return this.selectReadyConnector(
      EDGE_PROTOCOL_VERSION,
      true,
      closingCandidate,
      this.contractRolloutState.activeContractRevision,
    );
  }

  private readConnectorAttachment(webSocket: WebSocket): ConnectorAttachment | null {
    const attachment = webSocket.deserializeAttachment();
    if (
      typeof attachment !== "object" ||
      attachment === null ||
      !("role" in attachment) ||
      attachment.role !== "connector" ||
      !("ready" in attachment) ||
      typeof attachment.ready !== "boolean" ||
      !("protocolVersion" in attachment) ||
      typeof attachment.protocolVersion !== "number"
    ) {
      return null;
    }

    if (
      "connectionGeneration" in attachment &&
      attachment.connectionGeneration !== undefined &&
      (typeof attachment.connectionGeneration !== "number" ||
        !Number.isSafeInteger(attachment.connectionGeneration) ||
        attachment.connectionGeneration <= 0)
    ) return null;
    if (
      "contractCompatible" in attachment &&
      attachment.contractCompatible !== undefined &&
      typeof attachment.contractCompatible !== "boolean"
    ) return null;
    if (
      "runtime" in attachment &&
      attachment.runtime !== undefined &&
      !isConnectorRuntimeIdentity(attachment.runtime)
    ) return null;
    if (
      "disconnectRecorded" in attachment &&
      attachment.disconnectRecorded !== undefined &&
      typeof attachment.disconnectRecorded !== "boolean"
    ) return null;

    if ("receiptConnectionId" in attachment && attachment.receiptConnectionId !== undefined &&
        (typeof attachment.receiptConnectionId !== "string" || !RECEIPT_CONNECTION_ID.test(attachment.receiptConnectionId))) return null;
    return {
      role: "connector",
      ready: attachment.ready,
      ...("receiptConnectionId" in attachment && attachment.receiptConnectionId !== undefined
        ? { receiptConnectionId: attachment.receiptConnectionId as string } : {}),
      protocolVersion: attachment.protocolVersion,
      ...("connectionGeneration" in attachment && attachment.connectionGeneration !== undefined
        ? { connectionGeneration: attachment.connectionGeneration as number }
        : {}),
      ...("contractCompatible" in attachment && attachment.contractCompatible !== undefined
        ? { contractCompatible: attachment.contractCompatible as boolean }
        : {}),
      ...("runtime" in attachment && attachment.runtime !== undefined
        ? { runtime: attachment.runtime as ConnectorRuntimeIdentity }
        : {}),
      ...("disconnectRecorded" in attachment && attachment.disconnectRecorded !== undefined
        ? { disconnectRecorded: attachment.disconnectRecorded as boolean }
        : {}),
      ...("companionUpdates" in attachment && attachment.companionUpdates === true ? { companionUpdates: true } : {}),
    };
  }

  private getExecutionReadyConnectorGeneration(): number | null {
    const connector = this.getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    if (!connector) return null;
    return this.readConnectorAttachment(connector)?.connectionGeneration ?? null;
  }

  private refreshOpenConnectorContractCompatibility(): void {
    this.#ownerTransport?.disconnect();
    for (const webSocket of this.ctx.getWebSockets("connector")) {
      const attachment = this.readConnectorAttachment(webSocket);
      if (!attachment) continue;
      const contractCompatible = isConnectorContractCompatible(
        attachment.runtime,
        this.contractRolloutState,
      );
      webSocket.serializeAttachment({
        ...attachment,
        contractCompatible,
      } satisfies ConnectorAttachment);
    }
  }

  private updateConnectorTelemetry(event: ConnectorTelemetryEvent): void {
    this.ctx.waitUntil(this.connectorTelemetry.record(event).then(() => undefined));
  }

  private recordConnectorDisconnect(
    webSocket: WebSocket,
    details: { source: "close" | "error"; closeCode?: number; wasClean?: boolean },
  ): void {
    const attachment = this.readConnectorAttachment(webSocket);
    if (!attachment || attachment.disconnectRecorded === true) return;
    const selectedBeforeDisconnect = this.getPreferredExecutionReadyConnector({
      webSocket,
      attachment,
    });
    const wasSelected = selectedBeforeDisconnect === webSocket;
    const wasReady = attachment.ready;
    webSocket.serializeAttachment({
      ...attachment,
      ready: false,
      disconnectRecorded: true,
    } satisfies ConnectorAttachment);
    if (!wasSelected) return;

    this.updateConnectorTelemetry({
      type: "disconnected",
      at: new Date().toISOString(),
      ...(attachment.connectionGeneration === undefined ? {} : { connectionGeneration: attachment.connectionGeneration }),
      wasReady,
      source: details.source,
      ...(details.closeCode === undefined ? {} : { closeCode: details.closeCode }),
      ...(details.wasClean === undefined ? {} : { wasClean: details.wasClean }),
    });

    const fallback = this.getPreferredExecutionReadyConnector();
    const fallbackRuntime = fallback ? this.readConnectorAttachment(fallback)?.runtime : undefined;
    if (fallback) {
      this.updateConnectorTelemetry({
        type: "ready",
        at: new Date().toISOString(),
        ...(fallbackRuntime === undefined ? {} : { runtime: fallbackRuntime }),
      });
    }
  }

  private failPendingRequestsForConnector(connector: WebSocket, reason: string): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.connector !== connector) continue;
      clearTimeout(pending.timeout);
      pending.releaseAbort();
      pending.resolve(pending.unavailableResponse?.() ?? jsonResponse({ error: reason }, 503));
      this.pending.delete(requestId);
    }
  }
}

const COMPANION_LOCAL_REPOSITORY_TOOLS = new Set([
  "discover_local_repositories",
  "materialize_repository",
  "sync_repository",
]);

function isPreferredConnectorAttachment(
  candidate: ConnectorAttachment,
  current: ConnectorAttachment,
): boolean {
  if (candidate.protocolVersion !== EDGE_PROTOCOL_VERSION ||
      current.protocolVersion !== EDGE_PROTOCOL_VERSION) {
    return false;
  }
  return isPreferredConnectorRuntime(candidate.runtime, current.runtime);
}

function isConnectorRuntimeIdentity(value: unknown): value is ConnectorRuntimeIdentity {
  if (!isRecord(value)) return false;
  return value.version === 1 &&
    typeof value.connectorInstanceId === "string" &&
    Number.isSafeInteger(value.connectionGeneration) &&
    (value.browserEpoch === undefined ||
      (typeof value.browserEpoch === "string" &&
       /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.browserEpoch))) &&
    typeof value.processStartedAt === "string" &&
    typeof value.catalogContractRevision === "string" &&
    typeof value.toolSetRevision === "string" &&
    Number.isSafeInteger(value.toolCount) &&
    typeof value.serverVersion === "string" &&
    Number.isSafeInteger(value.nodePid) &&
    Number.isSafeInteger(value.hostPid);
}

type DiscoveredRepositoryEntry = {
  name: string;
  path: string;
  workspaceId: string;
  remoteUrls: string[];
  dirty: boolean;
};

type InternalRepositoryBinding = {
  repositoryId: string;
  name: string;
  path: string;
  workspaceId: string;
  remoteUrls: string[];
  managed: boolean;
};

type InternalBoundRepository = {
  repositoryId: string;
  workspaceId: string;
  path: string;
};

type WorkspaceListEntry = {
  id: string;
  name: string;
  workspaceKind?: "repository" | "aggregate";
  enabled: true;
  permissionProfile: string;
  confirmationMode: string;
  writesEnabled: boolean;
  shellsEnabled: boolean;
  allowedShells: string[];
};

function readMcpToolInvocation(value: unknown): { id: string | number | null; name: string; arguments: Record<string, unknown> } | null {
  if (!isRecord(value) || value.jsonrpc !== "2.0" || value.method !== "tools/call" || !isRecord(value.params) || typeof value.params.name !== "string") return null;
  const args = value.params.arguments === undefined ? {} : isRecord(value.params.arguments) ? value.params.arguments : null;
  if (!args) return null;
  return {
    id: typeof value.id === "string" || typeof value.id === "number" ? value.id : null,
    name: value.params.name,
    arguments: args,
  };
}

async function readDiscoveredRepositoriesResponse(
  response: Response,
): Promise<DiscoveredRepositoryEntry[] | null> {
  const structured = await readMcpStructuredContent(response);
  if (!structured || !Array.isArray(structured.repositories)) return null;
  const repositories: DiscoveredRepositoryEntry[] = [];
  for (const value of structured.repositories) {
    if (!isRecord(value) ||
        typeof value.name !== "string" ||
        typeof value.path !== "string" ||
        typeof value.workspaceId !== "string" ||
        value.git !== true ||
        typeof value.dirty !== "boolean" ||
        !Array.isArray(value.remoteUrls) ||
        !value.remoteUrls.every((remote) => typeof remote === "string")) return null;
    repositories.push({
      name: value.name,
      path: value.path,
      workspaceId: value.workspaceId,
      remoteUrls: [...value.remoteUrls] as string[],
      dirty: value.dirty,
    });
  }
  return repositories;
}

async function readInternalBindingsResponse(
  response: Response,
): Promise<InternalBoundRepository[] | null> {
  const structured = await readMcpStructuredContent(response);
  if (!structured || !Array.isArray(structured.bound)) return null;
  const bound: InternalBoundRepository[] = [];
  for (const value of structured.bound) {
    if (!isRecord(value) ||
        typeof value.repositoryId !== "string" ||
        typeof value.workspaceId !== "string" ||
        typeof value.path !== "string") return null;
    bound.push({
      repositoryId: value.repositoryId,
      workspaceId: value.workspaceId,
      path: value.path,
    });
  }
  return bound;
}

async function readInternalMaterializationResponse(
  response: Response,
): Promise<InternalBoundRepository | null> {
  const structured = await readMcpStructuredContent(response);
  if (!structured || !isRecord(structured.materialization)) return null;
  const value = structured.materialization;
  if (typeof value.repositoryId !== "string" ||
      typeof value.workspaceId !== "string" ||
      typeof value.path !== "string") {
    return null;
  }
  return {
    repositoryId: value.repositoryId,
    workspaceId: value.workspaceId,
    path: value.path,
  };
}

type InternalRelocationResult = {
  repositoryId: string;
  before: { workspaceId: string; path: string };
  after: { workspaceId: string; path: string };
};

async function readInternalRelocationResponse(response: Response): Promise<InternalRelocationResult | null> {
  const value = await readMcpStructuredContent(response);
  if (!value || typeof value.repositoryId !== "string" ||
      !isRecord(value.before) || !isRecord(value.after) ||
      typeof value.before.workspaceId !== "string" || typeof value.before.path !== "string" ||
      typeof value.after.workspaceId !== "string" || typeof value.after.path !== "string") return null;
  return {
    repositoryId: value.repositoryId,
    before: { workspaceId: value.before.workspaceId, path: value.before.path },
    after: { workspaceId: value.after.workspaceId, path: value.after.path },
  };
}

async function readMcpStructuredContent(
  response: Response,
): Promise<Record<string, unknown> | null> {
  if (!response.ok) return null;
  let body: unknown;
  try { body = await response.json(); } catch { return null; }
  if (!isRecord(body) || !isRecord(body.result) || body.result.isError === true ||
      !isRecord(body.result.structuredContent)) return null;
  return body.result.structuredContent;
}

async function personalBrowserSessionTaskId(request: Request, body: unknown, userId: string,
  nativeProvider?: string): Promise<string | undefined> {
  const session = progressSession(body);
  const header = request.headers.get("x-openai-session")?.trim();
  const source = session ? ["conversation", session]
    : header && header.length <= 200 ? ["openai-session", header] : undefined;
  // With no originating session, do not guess from another agent's active task.
  if (!source) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(nativeProvider
    ? ["personal-browser-task:v1", userId, "provider", nativeProvider, ...source]
    : ["personal-browser-task:v1", userId, ...source]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return "task-session-" + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function browserAffinityKey(
  userId: string,
  kind: "tab" | "task",
  id: string,
): string {
  return `browser-affinity:v1:${userId}:${kind}:${encodeURIComponent(id)}`;
}

function readClosedBrowserTabIds(value: Record<string, unknown>): string[] {
  if (!Array.isArray(value.closedTabIds)) return [];
  return value.closedTabIds
    .slice(0, 100)
    .filter((tabId): tabId is string =>
      typeof tabId === "string" && tabId.length > 0 && tabId.length <= 128,
    );
}

function collectBrowserAffinityIds(value: unknown): {
  tabIds: Set<string>;
  taskIds: Set<string>;
} {
  const tabIds = new Set<string>();
  const taskIds = new Set<string>();
  const visit = (current: unknown, depth: number): void => {
    if (depth > 8 || current === null || current === undefined) return;
    if (Array.isArray(current)) {
      for (const item of current.slice(0, 256)) visit(item, depth + 1);
      return;
    }
    if (!isRecord(current)) return;
    if (typeof current.tabId === "string" && current.tabId.length <= 128) {
      tabIds.add(current.tabId);
    }
    if (typeof current.taskId === "string" && current.taskId.length <= 128) {
      taskIds.add(current.taskId);
    }
    for (const nested of Object.values(current)) visit(nested, depth + 1);
  };
  visit(value, 0);
  return { tabIds, taskIds };
}

function companionPathKey(value: string, platform?: CompanionPlatform): string {
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/u, "");
  return platform === "windows"
    ? normalized.toLocaleLowerCase("en-US")
    : normalized;
}

function normalizedRepositoryDisplayName(value: string): string {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}

function nextAvailableRepositoryName(baseName: string, usedNames: Set<string>): string {
  const base = baseName.trim().slice(0, 200) || "Repository";
  if (!usedNames.has(normalizedRepositoryDisplayName(base))) return base;
  for (let suffix = 2; suffix <= 4096; suffix += 1) {
    const marker = ` (${suffix})`;
    const candidate = `${base.slice(0, Math.max(1, 200 - marker.length))}${marker}`;
    if (!usedNames.has(normalizedRepositoryDisplayName(candidate))) return candidate;
  }
  throw new Error("Repository name space is exhausted.");
}

async function readWorkspaceListResponse(response: Response): Promise<WorkspaceListEntry[] | null> {
  if (!response.ok) return null;
  let body: unknown;
  try { body = await response.json(); } catch { return null; }
  if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.structuredContent) || !Array.isArray(body.result.structuredContent.workspaces)) return null;
  const workspaces: WorkspaceListEntry[] = [];
  for (const value of body.result.structuredContent.workspaces) {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string" || value.enabled !== true ||
        typeof value.permissionProfile !== "string" || typeof value.confirmationMode !== "string" ||
        typeof value.writesEnabled !== "boolean" || typeof value.shellsEnabled !== "boolean" ||
        !Array.isArray(value.allowedShells) || !value.allowedShells.every((shell: unknown) => typeof shell === "string") ||
        (value.workspaceKind !== undefined && value.workspaceKind !== "repository" && value.workspaceKind !== "aggregate")) return null;
    workspaces.push({
      id: value.id,
      name: value.name,
      ...(value.workspaceKind === undefined ? {} : { workspaceKind: value.workspaceKind }),
      enabled: true,
      permissionProfile: value.permissionProfile,
      confirmationMode: value.confirmationMode,
      writesEnabled: value.writesEnabled,
      shellsEnabled: value.shellsEnabled,
      allowedShells: [...value.allowedShells] as string[],
    });
  }
  return workspaces;
}

function mcpToolSuccess(request: unknown, structuredContent: unknown): Response {
  const invocation = readMcpToolInvocation(request);
  return jsonResponse({
    jsonrpc: "2.0",
    id: invocation?.id ?? null,
    result: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    },
  });
}

function mcpToolError(request: unknown, code: string, message: string): Response {
  const invocation = readMcpToolInvocation(request);
  return jsonResponse({
    jsonrpc: "2.0",
    id: invocation?.id ?? null,
    result: {
      isError: true,
      content: [{ type: "text", text: `${code}: ${message}` }],
    },
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
