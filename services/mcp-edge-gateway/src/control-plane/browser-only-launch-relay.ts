import { vm2LaunchDiagnostic, type Vm2LaunchDiagnosticStage } from "./vm2-launch-diagnostics.js";
import { readVm2LaunchBinding, readVm2LaunchBootBinding, readVm2AnyLaunchIntent, readVm2RecoveryLaunchIntent,
  readVm2HostFailedQuiescent,vm2RecoveryLaunchIntentSha256,type Vm2RecoveryLaunchIntent,type Vm2HostFailedQuiescent, readVm2LaunchReceipt, vm2LaunchIntentSha256,
  isVm2LaunchDigest, isVm2LaunchOperationId, type Vm2AnyLaunchIntent, type Vm2LaunchBinding, type Vm2LaunchBootBinding,
  readVm2OffInstallIntent, vm2OffInstallIntentSha256, readVm2OffPrepareIntent, vm2OffPrepareIntentSha256, type Vm2OffPrepareIntent,
  type Vm2OffInstallIntent, type Vm2LaunchBootIntent, type Vm2LaunchHostClaim } from "@vs-code-gpt/shared/browser-only-launch-contract";

import { readVm2RecoveryPlacementApproval,matchesVm2RecoveryPlacementWitness,type Vm2RecoveryPlacementApproval } from "./native-recovery-placement.js";
import type { Vm2RecoveryPlacement } from "./browser-only-launch-intent.js";
import { Vm2EphemeralOffAcquireRelay, type OffAcquireReceipt, type OffAcquireStateAuthority } from "./native-off-acquire-ephemeral-relay.js";

export const BROWSER_ONLY_LAUNCH_RELAY_PATH = "/internal/vm2-launch/v1/relay";
const RECORD = "browser-only:launch-relay:v1";
const MAX_BODY = 8192;
const OBSERVE_MS = 30_000;
const RETAIN_MS = 5000;

export interface BrowserOnlyLaunchRelayEnv {
  MCP_EDGE_ENABLED?: string;
  MCP_PUBLIC_BASE_URL?: string;
  MCP_VM2_LAUNCH_RELAY_ENABLED?: string;
  MCP_VM2_NATIVE_RECOVERY_ENABLED?: string;
  MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256?: string;
}

export type LaunchRelayPrior = { operationId: string; intentSha256: string; connectionGeneration: number };
export type LaunchRelayOff =
  | { version: 1; kind: "host-off"; policyRevision: number; binding: Vm2LaunchBinding; connectionGeneration: 0; observedAtMs: number }
  | { version: 2; kind: "host-off"; policyRevision: number; binding: Vm2LaunchBootBinding; connectionGeneration: 0; observedAtMs: number }
  | { version: 1; kind: "slot-off"; operationId: string; intentSha256: string; connectionGeneration: number; observedAtMs: number };
export type LaunchRelayFailedQuery=Readonly<{intent:Exclude<RelayLaunchIntent,{version:1}>;intentSha256:string;connectionGeneration:number}>;
type RelayLaunchIntent=Vm2AnyLaunchIntent|Vm2RecoveryLaunchIntent;
const relayIntentDigest=(i:RelayLaunchIntent)=>i.version===3?vm2RecoveryLaunchIntentSha256(i):vm2LaunchIntentSha256(i);
export type LaunchRelayEnvelope = { intent: RelayLaunchIntent; signature: string };
type StatusQuery = LaunchRelayPrior | { operationId: null; intentSha256: null; connectionGeneration: 0 };
export type LaunchRelayReleaseQuery = Readonly<{
  nonce: string;
  priorIntent: Vm2LaunchBootIntent;
  priorIntentSha256: string;
  priorGeneration: number;
}>;
export type LaunchRelayReleaseWitness = Readonly<{
  version: 1;
  kind: "installed-release-off";
  nonce: string;
  priorIntentSha256: string;
  priorGeneration: number;
  binding: Vm2LaunchBootBinding;
  artifact: Readonly<{
    repositoryId: string; sourceCommit: string; archiveLength: number; archiveSha256: string;
    manifestSha256: string; bundleSha256: string; runId: string; runAttempt: 1; artifactId: string;
  }>;
  grantSha256: string;
  settledSha256: string;
  observedAtMs: number;
}>;
export type LaunchRelayPendingGrant = Readonly<{
  version: 1; kind: "prepared-release-off-grant"; nonce: string; priorIntentSha256: string; priorGeneration: number;
  priorBinding: Vm2LaunchBootBinding; artifact: LaunchRelayReleaseWitness["artifact"];
  grantSha256: string; candidateKey: string; grantExpiresAtMs: number; observedAtMs: number;
}>;
export type LaunchRelayInstallSelector = Readonly<{operationId:string;intentSha256:string;candidateKey:string;grantSha256:string}>;
export type LaunchRelayInstallResult = LaunchRelayInstallSelector & Readonly<{
  version:1;status:"install-dispatched"|"installed-off"|"reconciliation-required";
}>;
export type OffPrepareSelector=Readonly<{operationId:string;intentSha256:string}>;
export type OffPrepareResult=OffPrepareSelector & (
  Readonly<{version:1;status:"prepare-dispatched"|"reconciliation-required"}> |
  Readonly<{version:1;status:"pending-prepared";candidateKey:string;grantSha256:string}>);
type InstallWork =
  | { kind:"prepare-off-grant";payload:{offPrepare:{intent:Vm2OffPrepareIntent;signature:string}} }
  | { kind:"observe-prepare-off-grant";payload:{offPrepareStatus:OffPrepareSelector} }
  | { kind:"observe-release-pending-grant"; payload:{releasePendingGrant:LaunchRelayReleaseQuery} }
  | { kind:"install-off"; payload:{offInstall:{intent:Vm2OffInstallIntent;signature:string}} }
  | { kind:"observe-install-off"; payload:{offInstallStatus:LaunchRelayInstallSelector} };
type Work = InstallWork
  | { kind: "observe-off"; payload: { status: StatusQuery } }
  | {kind:"observe-failed-quiescent";payload:{failedQuiescent:LaunchRelayFailedQuery}}
  | {kind:"observe-recovery-placement";payload:{recoveryPlacement:Vm2RecoveryPlacementApproval}}
  | { kind: "observe-release-transition"; payload: { releaseTransition: LaunchRelayReleaseQuery } }
  | { kind: "launch"; payload: LaunchRelayEnvelope };
type Job = Work & { version: 1; requestId: string; issuedAtMs: number; expiresAtMs: number };
type Row = {
  job: Job;
  state: "queued" | "claimed" | "done" | "cancelled";
  result?: unknown;
};
type ClaimAuthorizer = (intent: RelayLaunchIntent, intentSha256: string, tx: DurableObjectTransaction) => Promise<boolean>;
/** Recheck the independently authorized exact one-use observation; relay bearer is never authority. */
type ReleaseObserverAuthorizer = (query: LaunchRelayReleaseQuery, tx: DurableObjectTransaction) => Promise<boolean>;
/** Only a separately authorized exact local operation may queue, claim or finish
 * install work. Claim may commit its immutable authority transition in the same
 * transaction as claiming the transport row. It must never dispatch from the callback. */
export type OffInstallRelayAuthorize = (work:InstallWork,tx:DurableObjectTransaction,
  step:"enqueue"|"claim"|"finish")=>Promise<boolean>;

type AuthenticatedFailedObservation=Readonly<{receipt:Vm2HostFailedQuiescent;readbackObservedAtMs:number}>;
function recoveryObservationEnvelope(raw:unknown,kind:"host-failed-quiescent-readback"|"recovery-placement-readback",job:Job):
  {receipt:unknown;readbackObservedAtMs:number}|null{
  if(shape(raw,["version","kind","observedAtMs","receipt"])){
    if(raw.version!==1||raw.kind!==kind||!fresh(raw.observedAtMs,job)||!raw.receipt||typeof raw.receipt!=="object"||
      !Object.hasOwn(raw.receipt,"observedAtMs"))return null;
    const inner=(raw.receipt as {observedAtMs?:unknown}).observedAtMs;
    if(typeof inner!=="number"||!positiveInt(inner)||inner>raw.observedAtMs)return null;
    return {receipt:raw.receipt,readbackObservedAtMs:raw.observedAtMs};
  }
  if(!raw||typeof raw!=="object"||!Object.hasOwn(raw,"observedAtMs"))return null;
  const stamp=(raw as {observedAtMs?:unknown}).observedAtMs;
  return fresh(stamp,job)?{receipt:raw,readbackObservedAtMs:stamp}:null;
}
function readFailedQuiescentWitness(raw:unknown,q:LaunchRelayFailedQuery,job:Job):AuthenticatedFailedObservation|null{
  const observation=recoveryObservationEnvelope(raw,"host-failed-quiescent-readback",job);
  const w=observation&&readVm2HostFailedQuiescent(observation.receipt);
  return observation&&w&&w.operationId===q.intent.operationId&&w.intentSha256===q.intentSha256&&
    w.intentExpiresAtMs===q.intent.expiresAtMs&&w.policyRevision===q.intent.policyRevision&&
    JSON.stringify(w.binding)===JSON.stringify(q.intent.binding)&&w.connectionGeneration===q.connectionGeneration
    ?{receipt:w,readbackObservedAtMs:observation.readbackObservedAtMs}:null;
}
function readRecoveryPlacementWitness(raw:unknown,q:Vm2RecoveryPlacementApproval,job:Job):Vm2RecoveryPlacement|null{
  const observation=recoveryObservationEnvelope(raw,"recovery-placement-readback",job);
  return observation&&matchesVm2RecoveryPlacementWitness(observation.receipt,q)?observation.receipt:null;
}
export class Vm2LaunchRelayUncertain extends Error {
  constructor() { super("VM2_LAUNCH_RELAY_RECONCILIATION_REQUIRED"); }
}

const tokenPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const signaturePattern = /^[0-9a-f]{128}$/;
const hidden = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
const empty = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
function shape(x: unknown, keys: string[]): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x) &&
    Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));
}
function positiveInt(n: unknown): n is number { return typeof n === "number" && Number.isSafeInteger(n) && n > 0; }

export function isBrowserOnlyLaunchRelayRequest(request: Request): boolean {
  return new URL(request.url).pathname === BROWSER_ONLY_LAUNCH_RELAY_PATH;
}

function configured(env: BrowserOnlyLaunchRelayEnv): boolean {
  return env.MCP_EDGE_ENABLED === "true" && env.MCP_VM2_LAUNCH_RELAY_ENABLED === "true" &&
    typeof env.MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256 === "string" && tokenPattern.test(env.MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256);
}

export async function authorizeBrowserOnlyLaunchRelay(request: Request, env: BrowserOnlyLaunchRelayEnv): Promise<boolean> {
  if (!configured(env) || request.signal.aborted || request.method !== "POST" ||
      request.headers.get("content-type") !== "application/json" || !env.MCP_PUBLIC_BASE_URL) return false;
  const url = new URL(request.url);
  try {
    const base = new URL(env.MCP_PUBLIC_BASE_URL);
    if (base.protocol !== "https:" || base.username || base.password || base.port ||
        url.origin !== base.origin || url.pathname !== BROWSER_ONLY_LAUNCH_RELAY_PATH || url.search) return false;
  } catch { return false; }
  const token = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  if (!token) return false;
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const expected = env.MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256!;
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual[i]! ^ Number.parseInt(expected.slice(i * 2, i * 2 + 2), 16);
  return difference === 0 && !request.signal.aborted;
}

async function boundedJson(request: Request): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^[1-9][0-9]{0,3}$/.test(declared) || Number(declared) > MAX_BODY)) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const data = new Uint8Array(MAX_BODY);
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (request.signal.aborted || size + next.value.byteLength > data.byteLength) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      data.set(next.value, size);
      size += next.value.byteLength;
    }
    if (declared !== null && size !== Number(declared)) return null;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size))) as unknown;
  } catch { return null; }
  finally { reader.releaseLock(); }
}

function readOff(result: unknown, prior: LaunchRelayPrior | null, job: Job): LaunchRelayOff | null {
  if (!prior) {
    if (!shape(result, ["version", "kind", "policyRevision", "binding", "connectionGeneration", "observedAtMs"]) ||
        result.kind !== "host-off" || result.connectionGeneration !== 0 ||
        !positiveInt(result.policyRevision) || !fresh(result.observedAtMs, job)) return null;
    if (result.version === 1) {
      const binding = readVm2LaunchBinding(result.binding);
      return binding ? { version: 1, kind: "host-off", policyRevision: result.policyRevision, binding,
        connectionGeneration: 0, observedAtMs: result.observedAtMs } : null;
    }
    if (result.version !== 2) return null;
    const binding = readVm2LaunchBootBinding(result.binding);
    return binding ? { version: 2, kind: "host-off", policyRevision: result.policyRevision, binding,
      connectionGeneration: 0, observedAtMs: result.observedAtMs } : null;
  }
  if (!shape(result, ["version", "kind", "operationId", "intentSha256", "connectionGeneration", "observedAtMs"]) ||
      result.version !== 1 || result.kind !== "slot-off" || result.operationId !== prior.operationId ||
      result.intentSha256 !== prior.intentSha256 || result.connectionGeneration !== prior.connectionGeneration ||
      !fresh(result.observedAtMs, job)) return null;
  return { version: 1, kind: "slot-off", ...prior, observedAtMs: result.observedAtMs };
}
async function readReleaseQuery(raw: unknown): Promise<LaunchRelayReleaseQuery | null> {
  if (!shape(raw, ["nonce", "priorIntent", "priorIntentSha256", "priorGeneration"]) ||
      typeof raw.nonce !== "string" || !uuidPattern.test(raw.nonce) || !isVm2LaunchDigest(raw.priorIntentSha256) ||
      !positiveInt(raw.priorGeneration)) return null;
  const priorIntent = readVm2AnyLaunchIntent(raw.priorIntent);
  if (priorIntent?.version !== 2 || raw.nonce === priorIntent.operationId ||
      raw.priorGeneration !== priorIntent.priorGeneration + 1 ||
      raw.priorIntentSha256 !== await vm2LaunchIntentSha256(priorIntent)) return null;
  return { nonce: raw.nonce, priorIntent, priorIntentSha256: raw.priorIntentSha256, priorGeneration: raw.priorGeneration };
}

function readReleaseWitness(raw: unknown, q: LaunchRelayReleaseQuery, job: Job): LaunchRelayReleaseWitness | null {
  if (!shape(raw, ["version", "kind", "nonce", "priorIntentSha256", "priorGeneration", "binding",
      "artifact", "grantSha256", "settledSha256", "observedAtMs"]) || raw.version !== 1 ||
      raw.kind !== "installed-release-off" || raw.nonce !== q.nonce || raw.priorIntentSha256 !== q.priorIntentSha256 ||
      raw.priorGeneration !== q.priorGeneration || !isVm2LaunchDigest(raw.grantSha256) ||
      !isVm2LaunchDigest(raw.settledSha256) || !fresh(raw.observedAtMs, job)) return null;
  const binding = readVm2LaunchBootBinding(raw.binding);
  const old = q.priorIntent.binding;
  const release = new Set(["sourceCommit", "archiveSha256", "launcherSha256", "unitSha256"]);
  if (!binding || binding.sourceCommit === old.sourceCommit || binding.archiveSha256 === old.archiveSha256 ||
      (Object.keys(binding) as (keyof Vm2LaunchBootBinding)[]).some(k => !release.has(k) && binding[k] !== old[k])) return null;
  const v = raw.artifact;
  const id = (s: unknown): s is string => typeof s === "string" && /^[1-9][0-9]{0,19}$/.test(s);
  if (!shape(v, ["repositoryId", "sourceCommit", "archiveLength", "archiveSha256", "manifestSha256", "bundleSha256",
      "runId", "runAttempt", "artifactId"]) || !id(v.repositoryId) || v.sourceCommit !== binding.sourceCommit ||
      v.archiveSha256 !== binding.archiveSha256 || !positiveInt(v.archiveLength) || v.archiveLength > 128 * 1024 * 1024 ||
      !isVm2LaunchDigest(v.manifestSha256) || !isVm2LaunchDigest(v.bundleSha256) || !id(v.runId) ||
      v.runAttempt !== 1 || !id(v.artifactId)) return null;
  const artifact = { repositoryId: v.repositoryId, sourceCommit: binding.sourceCommit, archiveLength: v.archiveLength,
    archiveSha256: binding.archiveSha256, manifestSha256: v.manifestSha256, bundleSha256: v.bundleSha256,
    runId: v.runId, runAttempt: v.runAttempt, artifactId: v.artifactId } as const;
  return { version: 1, kind: "installed-release-off", nonce: q.nonce, priorIntentSha256: q.priorIntentSha256,
    priorGeneration: q.priorGeneration, binding, artifact, grantSha256: raw.grantSha256,
    settledSha256: raw.settledSha256, observedAtMs: raw.observedAtMs };
}

function isInstallMutation(work: Work): work is Extract<InstallWork,{kind:"install-off"|"prepare-off-grant"}> {
  return work.kind === "install-off"||work.kind==="prepare-off-grant";
}
function isInstallWork(work:Work):work is InstallWork {
  return isInstallMutation(work)||work.kind==="observe-release-pending-grant"||work.kind==="observe-install-off"||
    work.kind==="observe-prepare-off-grant";
}
function readPrepareSelector(raw:unknown):OffPrepareSelector|null{
  return shape(raw,["operationId","intentSha256"])&&isVm2LaunchOperationId(raw.operationId)&&isVm2LaunchDigest(raw.intentSha256)
    ? {operationId:raw.operationId,intentSha256:raw.intentSha256}:null;
}
function readPrepareResult(raw:unknown,q:OffPrepareSelector):OffPrepareResult|null{
  const common=["version","status","operationId","intentSha256"];
  if(shape(raw,common)&&raw.version===1&&raw.operationId===q.operationId&&raw.intentSha256===q.intentSha256&&
    (raw.status==="prepare-dispatched"||raw.status==="reconciliation-required"))return {version:1,status:raw.status,...q};
  if(!shape(raw,[...common,"candidateKey","grantSha256"])||raw.version!==1||raw.status!=="pending-prepared"||
    raw.operationId!==q.operationId||raw.intentSha256!==q.intentSha256||!isVm2LaunchDigest(raw.candidateKey)||
    !isVm2LaunchDigest(raw.grantSha256))return null;
  return {version:1,status:"pending-prepared",...q,candidateKey:raw.candidateKey,grantSha256:raw.grantSha256};
}
function readInstallSelector(raw:unknown):LaunchRelayInstallSelector|null {
  return shape(raw,["operationId","intentSha256","candidateKey","grantSha256"])&&
    isVm2LaunchOperationId(raw.operationId)&&isVm2LaunchDigest(raw.intentSha256)&&
    isVm2LaunchDigest(raw.candidateKey)&&isVm2LaunchDigest(raw.grantSha256)
      ? {operationId:raw.operationId,intentSha256:raw.intentSha256,candidateKey:raw.candidateKey,grantSha256:raw.grantSha256}:null;
}
function readInstallResult(raw:unknown,expected:LaunchRelayInstallSelector):LaunchRelayInstallResult|null {
  if(!shape(raw,["version","status","operationId","intentSha256","candidateKey","grantSha256"])||raw.version!==1||
    (raw.status!=="install-dispatched"&&raw.status!=="installed-off"&&raw.status!=="reconciliation-required")||
    raw.operationId!==expected.operationId||raw.intentSha256!==expected.intentSha256||
    raw.candidateKey!==expected.candidateKey||raw.grantSha256!==expected.grantSha256)return null;
  return {version:1,status:raw.status,...expected};
}
async function installSelector(intent:Vm2OffInstallIntent):Promise<LaunchRelayInstallSelector|null>{
  const intentSha256=await vm2OffInstallIntentSha256(intent);
  return intentSha256?{operationId:intent.operationId,intentSha256,candidateKey:intent.candidateKey,grantSha256:intent.grantSha256}:null;
}
function readPreparedGrant(raw:unknown,q:LaunchRelayReleaseQuery,job:Job):LaunchRelayPendingGrant|null {
  if(!shape(raw,["version","kind","nonce","priorIntentSha256","priorGeneration","priorBinding","artifact",
    "grantSha256","candidateKey","grantExpiresAtMs","observedAtMs"])||raw.version!==1||raw.kind!=="prepared-release-off-grant"||
    raw.nonce!==q.nonce||raw.priorIntentSha256!==q.priorIntentSha256||raw.priorGeneration!==q.priorGeneration||
    !isVm2LaunchDigest(raw.grantSha256)||!isVm2LaunchDigest(raw.candidateKey)||!fresh(raw.observedAtMs,job)||
    !positiveInt(raw.grantExpiresAtMs)||raw.grantExpiresAtMs<=Date.now()||
    raw.grantExpiresAtMs>raw.observedAtMs+600_000)return null;
  const b=readVm2LaunchBootBinding(raw.priorBinding),v=raw.artifact;
  const id=(x:unknown):x is string=>typeof x==="string"&&/^[1-9][0-9]{0,19}$/u.test(x);
  if(!b||JSON.stringify(b)!==JSON.stringify(q.priorIntent.binding)||
    !shape(v,["repositoryId","sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256","runId","runAttempt","artifactId"])||
    v.repositoryId!=="1379020190"||typeof v.sourceCommit!=="string"||!/^[0-9a-f]{40}$/u.test(v.sourceCommit)||
    v.sourceCommit===b.sourceCommit||!isVm2LaunchDigest(v.archiveSha256)||v.archiveSha256===b.archiveSha256||
    !positiveInt(v.archiveLength)||v.archiveLength>128*1024*1024||!isVm2LaunchDigest(v.manifestSha256)||
    !isVm2LaunchDigest(v.bundleSha256)||!id(v.runId)||v.runAttempt!==1||!id(v.artifactId))return null;
  const artifact={repositoryId:v.repositoryId,sourceCommit:v.sourceCommit,archiveLength:v.archiveLength,archiveSha256:v.archiveSha256,
    manifestSha256:v.manifestSha256,bundleSha256:v.bundleSha256,runId:v.runId,runAttempt:1 as const,artifactId:v.artifactId};
  return {version:1,kind:"prepared-release-off-grant",nonce:q.nonce,priorIntentSha256:q.priorIntentSha256,
    priorGeneration:q.priorGeneration,priorBinding:b,artifact,grantSha256:raw.grantSha256,candidateKey:raw.candidateKey,
    grantExpiresAtMs:raw.grantExpiresAtMs,observedAtMs:raw.observedAtMs};
}

function fresh(n: unknown, job: Job): n is number {
  return positiveInt(n) && n >= job.issuedAtMs - 2000 && n <= Date.now() + 2000 && n < job.expiresAtMs;
}
function isFailure(value: unknown): boolean {
  return shape(value, ["status"]) && (value.status === "blocked" || value.status === "reconciliation-required");
}
function delay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, 250);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export class BrowserOnlyLaunchRelay {
  readonly #acquisition: Vm2EphemeralOffAcquireRelay;
  constructor(private readonly storage: DurableObjectStorage, private readonly env: BrowserOnlyLaunchRelayEnv,
    private readonly authorizeClaim?: ClaimAuthorizer,
    private readonly authorizeReleaseObserver?: ReleaseObserverAuthorizer,
    private readonly authorizeOffInstall?: OffInstallRelayAuthorize,
    acquireAuthority?: OffAcquireStateAuthority) {
    this.#acquisition = new Vm2EphemeralOffAcquireRelay(storage,acquireAuthority ? async (tx,plan,digest,step,result) =>
      await this.canReserveAcquisition(tx) && await acquireAuthority(tx,plan,digest,step,result) : undefined);
  }

  /** Existing fixed mailbox must be structurally idle. Do not treat an expired
   * claimed record, or execution in a previous DO instance, as absence. */
  async canReserveAcquisition(tx:{get<T>(key:string):Promise<T|undefined>}):Promise<boolean>{
    const prior=await tx.get<Row>(RECORD);
    return prior===undefined||prior?.state==="done"||prior?.state==="cancelled";
  }

  async acquireOfficialOffArtifact(plan:unknown,signature:string,downloadUrl:unknown,signal:AbortSignal):
    Promise<OffAcquireReceipt|null>{
    if(!configured(this.env)||signal.aborted)return null;
    return this.#acquisition.deliver(plan,signature,downloadUrl,signal);
  }

  async inspectOff(prior: LaunchRelayPrior | null, signal: AbortSignal, expectedVersion: 1 | 2 = 1): Promise<LaunchRelayOff | null> {
    if (expectedVersion !== 1 && expectedVersion !== 2) return null;
    if (prior && (!shape(prior, ["operationId", "intentSha256", "connectionGeneration"]) ||
        !isVm2LaunchOperationId(prior.operationId) || !isVm2LaunchDigest(prior.intentSha256) ||
        !positiveInt(prior.connectionGeneration))) return null;
    const diagnose = expectedVersion === 2 && prior === null;
    const finished = await this.roundTrip({ kind: "observe-off", payload: { status: prior ?? {
      operationId: null, intentSha256: null, connectionGeneration: 0,
    } } }, Date.now() + OBSERVE_MS, signal, diagnose);
    const off = finished ? readOff(finished.result, prior, finished.job) : null;
    const accepted = off && (off.kind === "slot-off" || off.version === expectedVersion) ? off : null;
    if (diagnose) vm2LaunchDiagnostic(!finished ? "off-transport-missing" :
      accepted ? "off-receipt-accepted" : "off-receipt-rejected");
    return accepted;
  }

  /** Transport only. The caller must tie the witness to independent official artifact/policy pins in one transaction. */
  async inspectReleaseTransition(input: LaunchRelayReleaseQuery, expiresAtMs: number,
    signal: AbortSignal): Promise<LaunchRelayReleaseWitness | null> {
    if (!this.authorizeReleaseObserver || !positiveInt(expiresAtMs) || signal.aborted) return null;
    const q = await readReleaseQuery(input);
    if (!q || expiresAtMs <= Date.now()) return null;
    const completed = await this.roundTrip({ kind: "observe-release-transition", payload: { releaseTransition: q } },
      Math.min(expiresAtMs, Date.now() + OBSERVE_MS), signal);
    return completed && !signal.aborted ? readReleaseWitness(completed.result, q, completed.job) : null;
  }

  async submitOffPrepare(raw:Vm2OffPrepareIntent,signature:string,signal:AbortSignal):Promise<OffPrepareResult|null>{
    const intent=readVm2OffPrepareIntent(raw),digest=intent&&await vm2OffPrepareIntentSha256(intent);
    if(!this.authorizeOffInstall||!intent||!digest||!signaturePattern.test(signature)||signal.aborted||intent.issuedAtMs>Date.now())return null;
    const q={operationId:intent.operationId,intentSha256:digest};
    const outcome=await this.roundTrip({kind:"prepare-off-grant",payload:{offPrepare:{intent,signature}}},intent.expiresAtMs,signal);
    if(!outcome||shape(outcome.result,["status"])&&outcome.result.status==="blocked")return null;
    const r=readPrepareResult(outcome.result,q);
    if(!r||r.status!=="prepare-dispatched"||signal.aborted)throw new Vm2LaunchRelayUncertain();
    return r;
  }
  async inspectOffPrepare(raw:OffPrepareSelector,deadline:number,signal:AbortSignal):Promise<OffPrepareResult|null>{
    const q=readPrepareSelector(raw);
    if(!q||!this.authorizeOffInstall||!positiveInt(deadline)||signal.aborted)return null;
    const outcome=await this.roundTrip({kind:"observe-prepare-off-grant",payload:{offPrepareStatus:q}},
      Math.min(deadline,Date.now()+15_000),signal);
    return outcome&&!signal.aborted?readPrepareResult(outcome.result,q):null;
  }

  async inspectPreparedOffInstall(input:LaunchRelayReleaseQuery,exclusiveDeadlineMs:number,signal:AbortSignal):
    Promise<LaunchRelayPendingGrant|null>{
    if(!this.authorizeOffInstall||!positiveInt(exclusiveDeadlineMs)||signal.aborted)return null;
    const query=await readReleaseQuery(input);
    if(!query||exclusiveDeadlineMs<=Date.now())return null;
    const result=await this.roundTrip({kind:"observe-release-pending-grant",payload:{releasePendingGrant:query}},
      Math.min(exclusiveDeadlineMs,Date.now()+49_000),signal);
    return result&&!signal.aborted?readPreparedGrant(result.result,query,result.job):null;
  }

  async submitOffInstall(intent:Vm2OffInstallIntent,signature:string,signal:AbortSignal):Promise<LaunchRelayInstallResult|null>{
    const parsed=readVm2OffInstallIntent(intent);
    if(!this.authorizeOffInstall||!parsed||!signaturePattern.test(signature)||signal.aborted||parsed.issuedAtMs>Date.now())return null;
    const selector=await installSelector(parsed);
    if(!selector)return null;
    const result=await this.roundTrip({kind:"install-off",payload:{offInstall:{intent:parsed,signature}}},
      parsed.expiresAtMs,signal);
    if(!result||shape(result.result,["status"])&&result.result.status==="blocked")return null;
    const receipt=readInstallResult(result.result,selector);
    if(signal.aborted||receipt?.status!=="install-dispatched")throw new Vm2LaunchRelayUncertain();
    return receipt;
  }

  async inspectOffInstall(selector:LaunchRelayInstallSelector,completionExpiresAtMs:number,signal:AbortSignal):
    Promise<LaunchRelayInstallResult|null>{
    const q=readInstallSelector(selector);
    if(!q||!this.authorizeOffInstall||!positiveInt(completionExpiresAtMs)||signal.aborted)return null;
    const result=await this.roundTrip({kind:"observe-install-off",payload:{offInstallStatus:q}},
      Math.min(completionExpiresAtMs,Date.now()+15_000),signal);
    return result&&!signal.aborted?readInstallResult(result.result,q):null;
  }

  async inspectFailedQuiescent(prior:LaunchRelayFailedQuery,signal:AbortSignal):Promise<AuthenticatedFailedObservation|null>{
    if(this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true"||!shape(prior,["intent","intentSha256","connectionGeneration"])||
      !isVm2LaunchDigest(prior.intentSha256)||!positiveInt(prior.connectionGeneration))return null;
    const intent=readVm2AnyLaunchIntent(prior.intent)??readVm2RecoveryLaunchIntent(prior.intent);
    if(!intent||intent.version===1||await relayIntentDigest(intent)!==prior.intentSha256||intent.priorGeneration+1!==prior.connectionGeneration||
      Date.now()<intent.expiresAtMs)return null;
    const result=await this.roundTrip({kind:"observe-failed-quiescent",payload:{failedQuiescent:prior}},Date.now()+OBSERVE_MS,signal);
    return result?readFailedQuiescentWitness(result.result,prior,result.job):null;
  }
  async inspectRecoveryPlacement(approval:Vm2RecoveryPlacementApproval,signal:AbortSignal):Promise<Vm2RecoveryPlacement|null>{
    if(this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true"||signal.aborted)return null;
    const q=readVm2RecoveryPlacementApproval(approval);if(!q)return null;
    const result=await this.roundTrip({kind:"observe-recovery-placement",payload:{recoveryPlacement:q}},Date.now()+OBSERVE_MS,signal);
    return result?readRecoveryPlacementWitness(result.result,q,result.job):null;
  }
  async submitLaunch(envelope: LaunchRelayEnvelope, signal: AbortSignal): Promise<Vm2LaunchHostClaim | null> {
    if (!shape(envelope, ["intent", "signature"]) || typeof envelope.signature !== "string" ||
        !signaturePattern.test(envelope.signature) || !this.authorizeClaim) return null;
    const intent = readVm2AnyLaunchIntent(envelope.intent) ?? (this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"?readVm2RecoveryLaunchIntent(envelope.intent):null);
    if (!intent || intent.issuedAtMs > Date.now()) return null;
    const digest = await relayIntentDigest(intent);
    const finished = await this.roundTrip({ kind: "launch", payload: { intent, signature: envelope.signature } },
      intent.expiresAtMs, signal);
    if (!finished) return null;
    if (signal.aborted) throw new Vm2LaunchRelayUncertain();
    if (shape(finished.result, ["status"]) && finished.result.status === "blocked") return null;
    const receipt = readVm2LaunchReceipt(finished.result);
    if (receipt?.kind !== "host-claimed" || receipt.operationId !== intent.operationId ||
        receipt.intentSha256 !== digest || !fresh(receipt.observedAtMs, finished.job)) {
      throw new Vm2LaunchRelayUncertain();
    }
    return receipt;
  }

  // Only called through the authenticated fixed public ingress and exact singleton DO.
  async fetch(request: Request, wakeVerifiedMaintenance?:()=>void): Promise<Response> {
    if (!(await authorizeBrowserOnlyLaunchRelay(request, this.env))) return hidden();
    const body = await boundedJson(request);
    if (request.signal.aborted) return hidden();
    if (shape(body, ["version", "kind"]) && body.version === 1 && body.kind === "poll") {
      // Authentication here permits waking a sealed internal candidate reader,
      // never authorizes any maintenance effect or supplies parameters.
      try { wakeVerifiedMaintenance?.(); } catch { /* Keep polling independent. */ }
      return (await this.#acquisition.poll(request.signal)) ?? this.poll(request.signal);
    }
    if (shape(body, ["version", "kind", "requestId", "result"]) && body.version === 1 && body.kind === "finish-acquire" &&
        typeof body.requestId === "string" && uuidPattern.test(body.requestId)) {
      return this.#acquisition.finish(body.requestId,body.result,request.signal);
    }
    if (shape(body, ["version", "kind", "requestId", "result"]) && body.version === 1 && body.kind === "finish" &&
        typeof body.requestId === "string" && uuidPattern.test(body.requestId)) {
      return this.finish(body.requestId, body.result, request.signal);
    }
    return hidden();
  }

  private async poll(signal: AbortSignal): Promise<Response> {
    const job = await this.storage.transaction(async (txn) => {
      const current = await txn.get<Row>(RECORD);
      if (!current || current.state !== "queued" || Date.now() >= current.job.expiresAtMs || signal.aborted) return null;
      if((current.job.kind==="observe-failed-quiescent"||current.job.kind==="observe-recovery-placement")&&this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true")return null;
      if (current.job.kind === "launch") {
        if(current.job.payload.intent.version===3&&this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true")return null;
        const intent = current.job.payload.intent;
        const digest = await relayIntentDigest(intent);
        // The owner/authority ledger, not the relay credential, gives permission.
        // Read the current grant+operation via this transaction's view so concurrent
        // revocation or newer reservations invalidate the claim before delivery.
        if (!digest || !await this.authorizeClaim?.(intent, digest, txn)) return null;
      }
      if (current.job.kind === "observe-release-transition" &&
          !await this.authorizeReleaseObserver?.(current.job.payload.releaseTransition, txn)) return null;
      if(isInstallWork(current.job)&&!await this.authorizeOffInstall?.(current.job,txn,"claim"))return null;
      if (Date.now() >= current.job.expiresAtMs || signal.aborted) {
        if(isInstallMutation(current.job))throw Error("VM2 OFF install authority expired during mailbox claim");
        return null;
      }
      await txn.put(RECORD, { job: current.job, state: "claimed" } satisfies Row);
      return current.job;
    });
    return job ? Response.json(job, { headers: { "cache-control": "no-store" } }) : empty();
  }

  private async finish(requestId: string, result: unknown, signal: AbortSignal): Promise<Response> {
    let diagnose = false;
    const accepted = await this.storage.transaction(async (txn) => {
      const current = await txn.get<Row>(RECORD);
      diagnose = current?.job.requestId === requestId && current.job.kind === "observe-off" &&
        current.job.payload.status.connectionGeneration === 0 && typeof result === "object" && result !== null &&
        "version" in result && result.version === 2;
      if (!current || current.state !== "claimed" || current.job.requestId !== requestId ||
          Date.now() >= current.job.expiresAtMs || signal.aborted) return false;
      const work = current.job;
      if(isInstallWork(work)&&!await this.authorizeOffInstall?.(work,txn,"finish"))return false;
      if (work.kind === "observe-release-transition" &&
          !await this.authorizeReleaseObserver?.(work.payload.releaseTransition, txn)) return false;
      if (!isFailure(result)) {
        if (work.kind === "observe-off") {
          const prior = work.payload.status;
          if (!readOff(result, prior.operationId === null ? null : prior, work)) return false;
        } else if(work.kind==="observe-failed-quiescent"){
          if(this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true"||!readFailedQuiescentWitness(result,work.payload.failedQuiescent,work))return false;
        } else if(work.kind==="observe-recovery-placement"){
          if(this.env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true"||!readRecoveryPlacementWitness(result,work.payload.recoveryPlacement,work))return false;
        } else if (work.kind === "observe-release-transition") {
          const witness = readReleaseWitness(result, work.payload.releaseTransition, work);
          if (!witness) return false;
          result = witness;
        } else if (work.kind === "observe-release-pending-grant") {
          const grant=readPreparedGrant(result,work.payload.releasePendingGrant,work);
          if(!grant)return false;
          result=grant;
        } else if (work.kind === "prepare-off-grant" || work.kind === "observe-prepare-off-grant") {
          const intent=work.kind==="prepare-off-grant"?work.payload.offPrepare.intent:null;
          const digest=intent&&await vm2OffPrepareIntentSha256(intent);
          const q=work.kind==="observe-prepare-off-grant"?work.payload.offPrepareStatus:
            intent&&digest?{operationId:intent.operationId,intentSha256:digest}:null;
          const receipt=q&&readPrepareResult(result,q);
          if(!receipt||work.kind==="prepare-off-grant"&&receipt.status!=="prepare-dispatched")return false;
          result=receipt;
        } else if (work.kind === "install-off" || work.kind === "observe-install-off") {
          const q=work.kind==="install-off"?await installSelector(work.payload.offInstall.intent):work.payload.offInstallStatus;
          const receipt=q&&readInstallResult(result,q);
          if(!receipt||work.kind==="install-off"&&receipt.status!=="install-dispatched")return false;
          result=receipt;
        } else {
          const receipt = readVm2LaunchReceipt(result);
          if (receipt?.kind !== "host-claimed" || !fresh(receipt.observedAtMs, work) ||
              receipt.operationId !== work.payload.intent.operationId ||
              receipt.intentSha256 !== await relayIntentDigest(work.payload.intent)) return false;
        }
      }
      if (Date.now() >= work.expiresAtMs || signal.aborted) return false;
      await txn.put(RECORD, { job: work, state: "done", result } satisfies Row);
      return true;
    });
    if (diagnose) vm2LaunchDiagnostic(accepted ? "off-finish-accepted" : "off-finish-rejected");
    return accepted ? empty() : hidden();
  }

  private async roundTrip(work: Work, expiresAtMs: number, signal: AbortSignal, diagnose = false): Promise<{
    job: Job; result: unknown;
  } | null> {
    const trace = (stage: Vm2LaunchDiagnosticStage) => { if (diagnose) vm2LaunchDiagnostic(stage); };
    const now = Date.now();
    if (!configured(this.env) || signal.aborted || now >= expiresAtMs || this.#acquisition.outstanding()) {
      trace("off-enqueue-denied");
      return null;
    }
    const job: Job = { ...work, version: 1, requestId: crypto.randomUUID(), issuedAtMs: now, expiresAtMs };
    const inserted = await this.storage.transaction(async (txn) => {
      const prev = await txn.get<Row>(RECORD);
      if (signal.aborted || Date.now() >= expiresAtMs || this.#acquisition.outstanding()) return false;
      if (prev && ((prev.state === "queued" || prev.state === "claimed") && Date.now() < prev.job.expiresAtMs ||
          prev.state === "done" && Date.now() < prev.job.expiresAtMs + RETAIN_MS)) return false;
      if (work.kind === "observe-release-transition" &&
          !await this.authorizeReleaseObserver?.(work.payload.releaseTransition, txn)) return false;
      if (signal.aborted || Date.now() >= expiresAtMs) return false;
      if(isInstallWork(work)&&!await this.authorizeOffInstall?.(work,txn,"enqueue"))return false;
      if(signal.aborted||Date.now()>=expiresAtMs||this.#acquisition.outstanding())return false;
      await txn.put(RECORD, { job, state: "queued" } satisfies Row);
      return true;
    }).catch(error => {
      trace("off-enqueue-exception");
      throw error;
    });
    if (!inserted) {
      trace("off-enqueue-denied");
      return null;
    }
    try {
      while (!signal.aborted && Date.now() < expiresAtMs) {
        const current = await this.storage.get<Row>(RECORD);
        if (current?.job.requestId !== job.requestId) break;
        if (current.state === "done" && !signal.aborted && Date.now() < expiresAtMs) {
          // Remove a completed transport item to allow the same call to proceed to launch.
          await this.storage.transaction(async (txn) => {
            const exact = await txn.get<Row>(RECORD);
            if (exact?.job.requestId === job.requestId && exact.state === "done") await txn.delete(RECORD);
          });
          return { job, result: current.result };
        }
        if (current.state === "cancelled") return null;
        await delay(signal);
      }
      trace(signal.aborted ? "off-await-aborted" : Date.now() >= expiresAtMs ? "off-await-timeout" : "off-await-ended");
    } catch {
      // Settle without ever retransmitting or allowing a new effect here.
      trace("off-transport-exception");
    }
    let safelyUnclaimed = false;
    try {
      safelyUnclaimed = await this.storage.transaction(async (txn) => {
        const current = await txn.get<Row>(RECORD);
        if (current?.job.requestId !== job.requestId || current.state !== "queued") return false;
        await txn.put(RECORD, { job, state: "cancelled" } satisfies Row);
        return true;
      });
    } catch {/* The caller's authority owns uncertain-effect reconciliation. */}
    if (!safelyUnclaimed && (work.kind === "launch" || isInstallMutation(work))) throw new Vm2LaunchRelayUncertain();
    return null;
  }
}
