import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { CredentialHandoff, type CredentialChallenge, type CredentialEnvelope } from "./credential-handoff.js";

const REPO = "iFael/mcp-access-stack";
const MAX_RESPONSE_BYTES = 128 * 1024;
const SHA = /^[a-f0-9]{40}$/u;
const OPERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

// Fixed provider adapter. No arbitrary URL, command, provider, token export or write.
async function readJson(fetchImpl: typeof fetch, path: string, secret: Buffer): Promise<unknown> {
  const response = await fetchImpl("https://api.github.com" + path, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/vnd.github+json", authorization: "Bearer " + secret.toString("utf8"),
      "x-github-api-version": "2022-11-28", "user-agent": "mcp-v3-credential-qualification" },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("github_credential_read_failed");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw Error("github_credential_response_limit");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { reader.releaseLock(); }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("github_credential_receipt_invalid");
  return value as Record<string, unknown>;
}
async function verifyInstallation(secret: Buffer, expectedSha: string, fetchImpl: typeof fetch): Promise<void> {
  // Unlike a public repository GET, this endpoint requires installation authentication.
  const scope = object(await readJson(fetchImpl, "/installation/repositories?per_page=2", secret));
  if (scope.total_count !== 1 || !Array.isArray(scope.repositories) || scope.repositories.length !== 1 ||
      object(scope.repositories[0]).full_name !== REPO) throw Error("github_credential_scope_mismatch");
  const ref = object(await readJson(fetchImpl, "/repos/" + REPO + "/git/ref/heads/main", secret));
  const target = object(ref.object);
  if (ref.ref !== "refs/heads/main" || target.type !== "commit" || target.sha !== expectedSha)
    throw Error("github_credential_sha_mismatch");
}

// In-process sender in the ephemeral GitHub job, never a public MCP input.
function seal(challenge: CredentialChallenge, credential: Buffer): CredentialEnvelope {
  const server = createPublicKey({ key: Buffer.from(challenge.publicKey, "base64url"), type: "spki", format: "der" });
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const shared = diffieHellman({ privateKey: keys.privateKey, publicKey: server });
  let key: Buffer | undefined;
  try {
    const context = Buffer.from(challenge.context, "utf8");
    key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(challenge.salt, "base64url"), context, 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(context);
    const encrypted = Buffer.concat([cipher.update(credential), cipher.final()]);
    return { publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      iv: iv.toString("base64url"), ciphertext: encrypted.toString("base64url"), tag: cipher.getAuthTag().toString("base64url") };
  } finally { shared.fill(0); key?.fill(0); }
}

/** One bounded real-provider operation using the existing single-use broker.
 * The caller owns the trusted job identity; this function takes ownership of
 * the credential buffer and wipes it on every path. Only a sanitized state escapes.
 * The GitHub job and native workflow receipt own durable dispatch reconciliation.
 */
export async function qualifyGitHubInstallation(input: {
  operationId: string; expectedMainSha: string; credential: Buffer; fetchImpl?: typeof fetch;
}): Promise<"succeeded" | "outcome_unknown" | "denied"> {
  let broker: CredentialHandoff | undefined;
  try {
    if (!OPERATION.test(input.operationId) || !SHA.test(input.expectedMainSha) ||
        input.credential.length < 20 || input.credential.length > 1024 ||
        input.credential.some(byte => !(byte >= 48 && byte <= 57 || byte >= 65 && byte <= 90 ||
          byte >= 97 && byte <= 122 || byte === 45 || byte === 46 || byte === 95))) return "denied";
    const binding = { ownerUserId: "github:iFael", workspaceId: "mcp-access-stack",
      provider: "github", consumer: "read-installation", operationId: input.operationId };
    broker = new CredentialHandoff([{ provider: binding.provider, consumer: binding.consumer,
      execute: async (_binding, secret) => verifyInstallation(secret, input.expectedMainSha, input.fetchImpl ?? fetch) }]);
    const challenge = broker.request(binding);
    if (!challenge) return "denied";
    const envelope = seal(challenge, input.credential);
    input.credential.fill(0);
    if (broker.submit(binding, challenge.id, envelope) !== "ready") return "denied";
    const state = await broker.execute(binding, challenge.id);
    // Same-ticket replay must return the terminal state without another provider call.
    if (await broker.execute(binding, challenge.id) !== state) return "outcome_unknown";
    return state === "succeeded" ? state : "outcome_unknown";
  } catch { return "outcome_unknown"; }
  finally { input.credential.fill(0); broker?.close(); }
}
