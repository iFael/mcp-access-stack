import { EDGE_PROTOCOL_VERSION } from "@mcp-access-stack/edge-protocol";
import {
  prepareBrowserOnlyInitialProof, signBrowserOnlyChallengeRequest, signBrowserOnlyInitialProof, type BrowserOnlySignerBinding,
} from "./browser-only-initial-proof-signer.js";

type AttachPresentation = Readonly<{
  endpoint: string;
  role: "browser-only";
  attemptId: string;
  proof: string;
  expiresAtMs: number;
}>;

type BrowserOnlyBootstrapTransport = Readonly<{
  // Installed by the dedicated VM2 service, not a page. The transport must not
  // follow redirects or attach cookies and maps only the typed issuer response.
  requestChallenge(request: Request): Promise<unknown>;
  // The future wire adapter owns encoding this presentation; no proof is put in a URL.
  attach(request: AttachPresentation): Promise<"attached" | "denied" | "unconfirmed">;
}>;

type BootstrapResult =
  | { kind: "attached" }
  | { kind: "denied" }
  | { kind: "unconfirmed"; phase: "request" | "attach" };

function issuerOutcome(raw: unknown): { kind: "issued"; challenge: unknown } | { kind: "denied" | "unconfirmed" } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { kind: "unconfirmed" };
  const keys = Reflect.ownKeys(raw);
  const kind = Object.getOwnPropertyDescriptor(raw, "kind")?.value;
  if (kind === "denied" && keys.length === 1) return { kind: "denied" };
  if (kind === "issued" && keys.length === 2) {
    const challenge = Object.getOwnPropertyDescriptor(raw, "challenge");
    if (challenge && Object.hasOwn(challenge, "value")) return { kind, challenge: challenge.value };
  }
  return { kind: "unconfirmed" };
}

/** One authorized request and at most one presentation to the same endpoint.
 * No owner password or VM1 token, no retry/reconnect policy, no runtime caller. */
export async function connectBrowserOnlyVm2Once(
  binding: BrowserOnlySignerBinding, key: CryptoKey, transport: BrowserOnlyBootstrapTransport,
  now: () => number = Date.now,
): Promise<BootstrapResult> {
  let phase: "request" | "attach" | undefined;
  let lastSample = 0;
  const clock = () => {
    const reading = now();
    if (!Number.isSafeInteger(reading) || reading <= 0 || reading < lastSample) return NaN;
    lastSample = reading;
    return reading;
  };

  try {
    const enrolled = Object.freeze({ ...binding });
    const signed = await signBrowserOnlyChallengeRequest(enrolled, `bcr_${crypto.randomUUID()}`, key, clock);
    if (!signed) return { kind: "denied" };

    const endpoint = new URL(enrolled.audience);
    endpoint.searchParams.set("protocol", String(EDGE_PROTOCOL_VERSION));
    const request = new Request(endpoint, {
      method: "POST",
      headers: { "x-mcp-connector-role": "browser-only", "content-type": "application/jwt" },
      body: signed.proof,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
    if (!(clock() < signed.expiresAtMs)) return { kind: "denied" };
    phase = "request";
    const issued = issuerOutcome(await transport.requestChallenge(request));
    if (issued.kind === "denied") return { kind: "denied" };
    if (issued.kind !== "issued") return { kind: "unconfirmed", phase };

    const plan = prepareBrowserOnlyInitialProof(issued.challenge, enrolled, clock());
    if (!plan) return { kind: "denied" };
    const proof = await signBrowserOnlyInitialProof(issued.challenge, enrolled, key, clock);
    if (!proof) return { kind: "denied" };
    endpoint.protocol = "wss:";
    const presentation = Object.freeze({
      endpoint: endpoint.href, role: "browser-only" as const, attemptId: plan.payload.jti,
      proof, expiresAtMs: plan.expiresAtMs,
    });
    if (!(clock() < plan.expiresAtMs)) return { kind: "denied" };
    phase = "attach";
    const attached = await transport.attach(presentation);
    if (attached === "denied") return { kind: "denied" };
    if (attached !== "attached" || !(clock() < plan.expiresAtMs)) return { kind: "unconfirmed", phase };
    return { kind: "attached" };
  } catch {
    // Safely report ambiguity only after an adapter call could have had an effect.
    return phase ? { kind: "unconfirmed", phase } : { kind: "denied" };
  }
}
