import { request as httpRequest, type IncomingMessage } from "node:http";

const TYPE = "application/vnd.mcp.browser-frame-request-v1+json";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MAX_JPEG = 384 * 1024;

type WorkerChannel = Readonly<{ origin: string; transportBearer: string; maxPayloadBytes: number }>;
type CurrentView = Readonly<{
  grantId: string;
  requestId: string;
  signal: AbortSignal;
  isCurrent(): boolean;
}>;

/** One frame over the existing authenticated loopback service. The caller
 * must already have the exact current grant from the admitted B session.
 * This port neither installs nor issues grants and has no production caller. */
export async function readBrowserOnlyWorkerFrame(
  channel: WorkerChannel, view: CurrentView,
): Promise<Uint8Array<ArrayBuffer> | null> {
  let body: IncomingMessage | undefined;
  try {
    const origin = new URL(channel.origin);
    const cap = Math.min(channel.maxPayloadBytes, MAX_JPEG);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.origin !== channel.origin ||
        !Number.isSafeInteger(cap) || cap < 4 || !channel.transportBearer ||
        view.grantId.length !== 36 || !ID.test(view.grantId) ||
        view.requestId.length !== 36 || !ID.test(view.requestId)) return null;
    const url = new URL("/operations", origin).href;
    const signal = AbortSignal.any([view.signal, AbortSignal.timeout(2_000)]);
    const active = () => !signal.aborted && view.isCurrent() === true;
    if (!active()) return null;
    const payload = JSON.stringify({ grantId: view.grantId, requestId: view.requestId });
    const response = body = await new Promise<IncomingMessage>((resolve, reject) => {
      // Direct numeric loopback: no ambient fetch dispatcher, agent, proxy,
      // redirects or content decoding.
      const post = httpRequest(url, {
        agent: false, method: "POST", signal,
        headers: { authorization: "Bearer " + channel.transportBearer, "content-type": TYPE,
          "content-length": Buffer.byteLength(payload), accept: "image/jpeg" },
      }, resolve);
      post.once("error", reject);
      post.end(payload);
    });
    const fields = response.headersDistinct;
    const header = (name: string) => fields[name]?.length === 1 ? fields[name][0] : undefined;
    if (!active() || response.statusCode !== 200 || header("content-type") !== "image/jpeg" ||
        header("cache-control") !== "no-store" || header("x-mcp-browser-frame-request-id") !== view.requestId ||
        fields["content-encoding"] !== undefined) return null;
    const length = header("content-length");
    if (fields["content-length"] !== undefined && length === undefined) return null;
    const size = length === undefined ? cap : Number(length);
    if (!Number.isSafeInteger(size) || size < 4 || size > cap || (length !== undefined && String(size) !== length)) return null;
    const bytes = new Uint8Array(size);
    let read = 0;
    for await (const chunk of response) {
      if (!active() || !Buffer.isBuffer(chunk) || chunk.byteLength > size - read) return null;
      bytes.set(chunk, read);
      read += chunk.byteLength;
    }
    if (!active() || !response.complete || read < 4 || (length !== undefined && read !== size) ||
        bytes[0] !== 255 || bytes[1] !== 216 || bytes[read - 2] !== 255 || bytes[read - 1] !== 217) return null;
    return read === size ? bytes : bytes.slice(0, read);
  } catch { return null; }
  finally { body?.destroy(); }
}
