/** Optional extension on the authenticated primary connector. Never a grant. */
import { EDGE_PROTOCOL_VERSION } from "./index.js";

const label = "vm1-owner-link-v1";
export const ownerFramePrefix = '["vm1-owner-link-v1",';
export const ownerSilenceMs = 10_000;
export type OwnerSocket = Readonly<{ hello: string; instance: string; generation: number }>;
export type OwnerBinding = OwnerSocket & Readonly<{ attempt: string; scope: string; until: number }>;
type Payload =
  | ["wait"]
  | ["waiting"]
  | ["stop"]
  | ["open", observation: string, expiry: number]
  | ["probe", challenge: string, sequence: number]
  | [
      "reply",
      observation: string,
      expiry: number,
      challenge: string,
      sequence: number,
      issued: number,
      authorizes: false,
    ];

function uuid(s: unknown): s is string {
  return (
    typeof s === "string" &&
    s.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(s)
  );
}
export function ownerDigest(s: unknown): s is string {
  return typeof s === "string" && s.length === 64 && /^[a-f0-9]+$/u.test(s) && s !== "0".repeat(64);
}
function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

// Read only from the existing hello/ready exchange, after the base protocol
// parser. A legacy peer simply ignores the additional property.
export function offerId(
  raw: string,
  type: "edge-hello" | "connector-ready" = "edge-hello",
): string | undefined {
  if (raw.length > 4096) return;
  try {
    const value = JSON.parse(raw);
    if (
      value?.type === type &&
      value.protocolVersion === EDGE_PROTOCOL_VERSION &&
      Object.hasOwn(value, "vm1ObservationV1") &&
      uuid(value.vm1ObservationV1) &&
      JSON.stringify(value) === raw
    )
      return value.vm1ObservationV1;
  } catch {
    /* No negotiation. */
  }
}

export function ownerFrame(key: OwnerBinding, [tag, ...rest]: Payload): string {
  return JSON.stringify([
    label,
    tag,
    key.hello,
    key.instance,
    key.generation,
    key.attempt,
    key.scope,
    key.until,
    ...rest,
  ]);
}

export function readOwnerFrame(
  raw: string,
  expected: OwnerSocket | OwnerBinding,
): { key: OwnerBinding; payload: Payload } | undefined {
  if (!raw.startsWith(ownerFramePrefix) || raw.length > 512) return;
  let fields: unknown;
  try {
    fields = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(fields) || JSON.stringify(fields) !== raw) return;
  const [, tag, hello, instance, generation, attempt, scope, until, ...rest] = fields;
  if (
    !uuid(hello) ||
    !uuid(instance) ||
    !positive(generation) ||
    !uuid(attempt) ||
    !ownerDigest(scope) ||
    !positive(until) ||
    hello !== expected.hello ||
    instance !== expected.instance ||
    generation !== expected.generation
  )
    return;
  if (
    "attempt" in expected &&
    (attempt !== expected.attempt || scope !== expected.scope || until !== expected.until)
  )
    return;
  const key = { hello, instance, generation, attempt, scope, until };
  const [a, b, c, d, e, f] = rest;
  if ((tag === "wait" || tag === "waiting" || tag === "stop") && !rest.length) return { key, payload: [tag] };
  if (tag === "probe" && rest.length === 2 && ownerDigest(a) && positive(b) && b <= 65_536)
    return { key, payload: [tag, a, b] };
  if (!uuid(a) || !positive(b) || b > until) return;
  if (tag === "open" && rest.length === 2) return { key, payload: [tag, a, b] };
  if (
    tag === "reply" &&
    rest.length === 6 &&
    ownerDigest(c) &&
    positive(d) &&
    d <= 65_536 &&
    positive(e) &&
    e < b &&
    f === false
  )
    return { key, payload: [tag, a, b, c, d, e, f] };
}
