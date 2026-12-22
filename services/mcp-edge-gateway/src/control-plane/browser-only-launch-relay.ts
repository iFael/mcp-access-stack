import { readVm2LaunchBinding, readVm2LaunchIntent, readVm2LaunchReceipt, vm2LaunchIntentSha256,
  isVm2LaunchDigest, isVm2LaunchOperationId, type Vm2LaunchIntent, type Vm2LaunchBinding,
  type Vm2LaunchHostClaim } from "@vs-code-gpt/shared/browser-only-launch-contract";

export const BROWSER_ONLY_LAUNCH_RELAY_PATH = "/internal/vm2-launch/v1/relay";
const RECORD = "browser-only:launch-relay:v1";
const MAX_BODY = 8192;
const OBSERVE_MS = 30_000;
const RETAIN_MS = 5000;

export interface BrowserOnlyLaunchRelayEnv {
  MCP_EDGE_ENABLED?: string;
  MCP_PUBLIC_BASE_URL?: string;
  MCP_VM2_LAUNCH_RELAY_ENABLED?: string;
  MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256?: string;
}

export type LaunchRelayPrior = { operationId: string; intentSha256: string; connectionGeneration: number };
export type LaunchRelayOff =
  | { version: 1; kind: "host-off"; policyRevision: number; binding: Vm2LaunchBinding; connectionGeneration: 0; observedAtMs: number }
  | { version: 1; kind: "slot-off"; operationId: string; intentSha256: string; connectionGeneration: number; observedAtMs: number };
export type LaunchRelayEnvelope = { intent: Vm2LaunchIntent; signature: string };
type StatusQuery = LaunchRelayPrior | { operationId: null; intentSha256: null; connectionGeneration: 0 };
type Work =
  | { kind: "observe-off"; payload: { status: StatusQuery } }
  | { kind: "launch"; payload: LaunchRelayEnvelope };
type Job = Work & { version: 1; requestId: string; issuedAtMs: number; expiresAtMs: number };
type Row = {
  job: Job;
  state: "queued" | "claimed" | "done" | "cancelled";
  result?: unknown;
};
type ClaimAuthorizer = (intent: Vm2LaunchIntent, intentSha256: string, tx: DurableObjectTransaction) => Promise<boolean>;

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
        result.version !== 1 || result.kind !== "host-off" || result.connectionGeneration !== 0 ||
        !positiveInt(result.policyRevision) || !fresh(result.observedAtMs, job)) return null;
    const binding = readVm2LaunchBinding(result.binding);
    return binding ? { version: 1, kind: "host-off", policyRevision: result.policyRevision, binding,
      connectionGeneration: 0, observedAtMs: result.observedAtMs } : null;
  }
  if (!shape(result, ["version", "kind", "operationId", "intentSha256", "connectionGeneration", "observedAtMs"]) ||
      result.version !== 1 || result.kind !== "slot-off" || result.operationId !== prior.operationId ||
      result.intentSha256 !== prior.intentSha256 || result.connectionGeneration !== prior.connectionGeneration ||
      !fresh(result.observedAtMs, job)) return null;
  return { version: 1, kind: "slot-off", ...prior, observedAtMs: result.observedAtMs };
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
  constructor(private readonly storage: DurableObjectStorage, private readonly env: BrowserOnlyLaunchRelayEnv,
    private readonly authorizeClaim?: ClaimAuthorizer) {}

  async inspectOff(prior: LaunchRelayPrior | null, signal: AbortSignal): Promise<LaunchRelayOff | null> {
    if (prior && (!shape(prior, ["operationId", "intentSha256", "connectionGeneration"]) ||
        !isVm2LaunchOperationId(prior.operationId) || !isVm2LaunchDigest(prior.intentSha256) ||
        !positiveInt(prior.connectionGeneration))) return null;
    const finished = await this.roundTrip({ kind: "observe-off", payload: { status: prior ?? {
      operationId: null, intentSha256: null, connectionGeneration: 0,
    } } }, Date.now() + OBSERVE_MS, signal);
    return finished ? readOff(finished.result, prior, finished.job) : null;
  }

  async submitLaunch(envelope: LaunchRelayEnvelope, signal: AbortSignal): Promise<Vm2LaunchHostClaim | null> {
    if (!shape(envelope, ["intent", "signature"]) || typeof envelope.signature !== "string" ||
        !signaturePattern.test(envelope.signature) || !this.authorizeClaim) return null;
    const intent = readVm2LaunchIntent(envelope.intent);
    if (!intent || intent.issuedAtMs > Date.now()) return null;
    const digest = await vm2LaunchIntentSha256(intent);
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
  async fetch(request: Request): Promise<Response> {
    if (!(await authorizeBrowserOnlyLaunchRelay(request, this.env))) return hidden();
    const body = await boundedJson(request);
    if (request.signal.aborted) return hidden();
    if (shape(body, ["version", "kind"]) && body.version === 1 && body.kind === "poll") {
      return this.poll(request.signal);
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
      if (current.job.kind === "launch") {
        const intent = current.job.payload.intent;
        const digest = await vm2LaunchIntentSha256(intent);
        // The owner/authority ledger, not the relay credential, gives permission.
        // Read the current grant+operation via this transaction's view so concurrent
        // revocation or newer reservations invalidate the claim before delivery.
        if (!digest || !await this.authorizeClaim?.(intent, digest, txn)) return null;
      }
      if (Date.now() >= current.job.expiresAtMs || signal.aborted) return null;
      await txn.put(RECORD, { job: current.job, state: "claimed" } satisfies Row);
      return current.job;
    });
    return job ? Response.json(job, { headers: { "cache-control": "no-store" } }) : empty();
  }

  private async finish(requestId: string, result: unknown, signal: AbortSignal): Promise<Response> {
    const accepted = await this.storage.transaction(async (txn) => {
      const current = await txn.get<Row>(RECORD);
      if (!current || current.state !== "claimed" || current.job.requestId !== requestId ||
          Date.now() >= current.job.expiresAtMs || signal.aborted) return false;
      const work = current.job;
      if (!isFailure(result)) {
        if (work.kind === "observe-off") {
          const prior = work.payload.status;
          if (!readOff(result, prior.operationId === null ? null : prior, work)) return false;
        } else {
          const receipt = readVm2LaunchReceipt(result);
          if (receipt?.kind !== "host-claimed" || !fresh(receipt.observedAtMs, work) ||
              receipt.operationId !== work.payload.intent.operationId ||
              receipt.intentSha256 !== await vm2LaunchIntentSha256(work.payload.intent)) return false;
        }
      }
      await txn.put(RECORD, { job: work, state: "done", result } satisfies Row);
      return true;
    });
    return accepted ? empty() : hidden();
  }

  private async roundTrip(work: Work, expiresAtMs: number, signal: AbortSignal): Promise<{
    job: Job; result: unknown;
  } | null> {
    const now = Date.now();
    if (!configured(this.env) || signal.aborted || now >= expiresAtMs) return null;
    const job: Job = { ...work, version: 1, requestId: crypto.randomUUID(), issuedAtMs: now, expiresAtMs };
    const inserted = await this.storage.transaction(async (txn) => {
      const prev = await txn.get<Row>(RECORD);
      if (signal.aborted || Date.now() >= expiresAtMs) return false;
      if (prev && ((prev.state === "queued" || prev.state === "claimed") && Date.now() < prev.job.expiresAtMs ||
          prev.state === "done" && Date.now() < prev.job.expiresAtMs + RETAIN_MS)) return false;
      await txn.put(RECORD, { job, state: "queued" } satisfies Row);
      return true;
    });
    if (!inserted) return null;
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
    } catch {/* Settle without ever retransmitting or allowing a new effect here. */}
    let safelyUnclaimed = false;
    try {
      safelyUnclaimed = await this.storage.transaction(async (txn) => {
        const current = await txn.get<Row>(RECORD);
        if (current?.job.requestId !== job.requestId || current.state !== "queued") return false;
        await txn.put(RECORD, { job, state: "cancelled" } satisfies Row);
        return true;
      });
    } catch {/* The caller's authority owns uncertain-effect reconciliation. */}
    if (!safelyUnclaimed && work.kind === "launch") throw new Vm2LaunchRelayUncertain();
    return null;
  }
}
