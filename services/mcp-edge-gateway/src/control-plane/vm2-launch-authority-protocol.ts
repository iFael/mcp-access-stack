import {
  readVm2LaunchIntent, vm2LaunchIntentSha256, type Vm2LaunchIntent,
} from "@vs-code-gpt/shared/browser-only-launch-contract";

export const authorityUrl = "https://vm2-launch-authority.internal/v1/reserved";
export const signerUrl = "https://vm2-launch-signing.internal/v1/sign";
const HEX64 = /^[a-f0-9]{64}$/u;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const MAX_BYTES = 4096;
export type Vm2LaunchSignRequest = Readonly<{intent: Vm2LaunchIntent; intentSha256: string}>;
export type Vm2LaunchReservedEvidence = Readonly<{
  state: "reserved"; intentSha256: string; policyRevision: number; expiresAtMs: number
}>;

export function exactVm2Keys(x: unknown, keys: readonly string[]): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x) &&
    Object.keys(x).sort().join(",") === [...keys].sort().join(",");
}

export function matchesVm2LaunchPrivateToken(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== "string" || typeof expected !== "string" || !TOKEN.test(actual) || !TOKEN.test(expected)) return false;
  let different = 0;
  for (let i = 0; i < 43; i++) different |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return different === 0;
}

export function isVm2LaunchAuthorityRequest(request: Request): boolean {
  return request.url === authorityUrl && request.method === "POST";
}

export function vm2PrivateReply(value: unknown = null, status = 404): Response {
  return Response.json(value, {status, headers: {"cache-control": "no-store", "x-content-type-options": "nosniff"}});
}

export function makeVm2LaunchRequest(
  url: typeof signerUrl | typeof authorityUrl, token: string, body: Vm2LaunchSignRequest, signal: AbortSignal,
): Request {
  return new Request(url, {method: "POST", redirect: "error", signal, headers: {
    "content-type": "application/json", authorization: "Bearer " + token,
  }, body: JSON.stringify(body)});
}

export async function readVm2LaunchSignRequest(value: unknown): Promise<Vm2LaunchSignRequest | null> {
  if (!exactVm2Keys(value, ["intent","intentSha256"]) ||
      typeof value.intentSha256 !== "string" || !HEX64.test(value.intentSha256)) return null;
  const intent = readVm2LaunchIntent(value.intent);
  if (!intent || await vm2LaunchIntentSha256(intent) !== value.intentSha256) return null;
  return {intent, intentSha256: value.intentSha256};
}

export function currentVm2LaunchRequest(body: Vm2LaunchSignRequest, now = Date.now()): boolean {
  return Number.isSafeInteger(now) && now >= body.intent.issuedAtMs && now < body.intent.expiresAtMs;
}

export async function readVm2PrivateRequest(
  request: Request, url: typeof signerUrl | typeof authorityUrl, expected: unknown,
): Promise<Vm2LaunchSignRequest | null> {
  const header = request.headers.get("authorization");
  if (request.method !== "POST" || request.url !== url || request.signal.aborted ||
      request.headers.get("content-type") !== "application/json" || request.headers.has("content-encoding") ||
      !header?.startsWith("Bearer ") || !matchesVm2LaunchPrivateToken(header.slice(7), expected)) return null;
  const length = request.headers.get("content-length");
  if (length !== null && (!/^[1-9][0-9]{0,3}$/u.test(length) || Number(length) > MAX_BYTES)) return null;
  const stream = request.body?.getReader();
  if (!stream) return null;
  const deadline = Date.now() + 3_000;
  try {
    const bytes = new Uint8Array(MAX_BYTES);
    let size = 0;
    for (;;) {
      if (Date.now() >= deadline || request.signal.aborted) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([stream.read(), new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      })]).finally(() => clearTimeout(timer));
      if (!chunk || Date.now() >= deadline || request.signal.aborted) return null;
      const {value, done} = chunk;
      if (done) break;
      if (size + value.length > MAX_BYTES) return null;
      bytes.set(value, size);
      size += value.length;
    }
    if (length !== null && size !== Number(length)) return null;
    const raw = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0,size));
    const body = await readVm2LaunchSignRequest(JSON.parse(raw));
    return body && raw === JSON.stringify(body) && currentVm2LaunchRequest(body) ? body : null;
  } catch { return null; }
  finally { void stream.cancel().catch(() => {}); }
}

export function evidenceForVm2Launch(body: Vm2LaunchSignRequest): Vm2LaunchReservedEvidence {
  return {state:"reserved", intentSha256:body.intentSha256, policyRevision:body.intent.policyRevision,
    expiresAtMs:body.intent.expiresAtMs};
}

export function exactVm2LaunchEvidence(value: unknown, body: Vm2LaunchSignRequest): value is Vm2LaunchReservedEvidence {
  return exactVm2Keys(value, ["state","intentSha256","policyRevision","expiresAtMs"]) &&
    value.state === "reserved" && value.intentSha256 === body.intentSha256 &&
    value.policyRevision === body.intent.policyRevision && value.expiresAtMs === body.intent.expiresAtMs;
}

export async function handleVm2LaunchAuthorityRequest(
  request: Request, authorityToken: unknown, authorize: (intent: Vm2LaunchIntent, digest: string) => Promise<boolean>,
): Promise<Response> {
  try {
    const body = await readVm2PrivateRequest(request, authorityUrl, authorityToken);
    if (body && !request.signal.aborted && currentVm2LaunchRequest(body) &&
        await authorize(body.intent, body.intentSha256) === true &&
        !request.signal.aborted && currentVm2LaunchRequest(body)) return vm2PrivateReply(evidenceForVm2Launch(body), 200);
  } catch { /* Fail closed without exposing capabilities or provider errors. */ }
  return vm2PrivateReply();
}
